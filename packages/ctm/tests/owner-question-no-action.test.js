'use strict';

// @test-inputs: ../lib/program/owner-questions.js ../lib/program/push-guard.js ../lib/program/report.js ../lib/program/followups.js ../lib/program/followup-sweep.js ../lib/program/followups-flag.js ../lib/program/grants.js ../lib/program/standing-renewal.js ../lib/program/implicit-go.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/storage/program-followup-store.js ../lib/storage/program-owner-question-store.js ../../agent/skills/_templates/super-agent/templates/claude/SKILL.md ../../agent/skills/_templates/super-agent/templates/codex/SKILL.md

// A QUESTION THAT NEEDS
// NO OWNER ACTION CLOSES ITSELF AND IS NEVER SHOWN TO THE OWNER.
//
// The case: a question was restated to the owner even though a standing grant already covered the
// push. Three defences, one test file:
//
//   * `close()` grows `no_owner_action`: a `withdrawn` close that needs no owner action
//     drops the linked follow-up's owner flag (the follow-up STAYS open) and is refused while the
//     follow-up is open only when the flag is absent. A program's CURRENT EM (≠ asker) may close; a TL
//     of that program may not.
//   * a `ready` report whose push a usable grant already covers files its follow-up with
//     `needs_owner=0`, so NO owner question is opened and NO grant use is consumed.
//   * the follow-up sweep withdraws the owner question of an already-open covered push
//     (`close_kind='no_owner_action'`, the note naming the grant); a revoked/expired grant changes
//     nothing.
//   * `ownerQuestionBlock`'s last line is the sentence.
//   * after a no-action withdraw the EM has nothing: `listOpen`/`openSummary`/`openCount` empty
//     and `ownerQuestionBlock({questions, pendingGrants: []})` is `''`.
//   * merge-queue — a push that LANDS THROUGH THE MERGE QUEUE never
//     asks the owner: a ready report that itself names a `landing_job_id` files `needs_owner=0` (no
//     question), and a lane that names the landing job only on a LATER report has its already-open
//     question withdrawn by one sweep tick (`close_kind='no_owner_action'`, the merge-queue note). A
//     report with no landing job, or an earlier one, changes nothing.
//
// Tier: unit. In-memory better-sqlite3 through the REAL stores, the REAL report core, the REAL
// follow-up sweep and the REAL owner-question core — no port, no child process, nothing written in the
// tree. `process.env` is touched only inside a body with a `finally` restore.

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createFollowups } = require('../lib/program/followups');
const { createOwnerQuestions, ownerQuestionBlock } = require('../lib/program/owner-questions');
const { createFollowupSweep, SETTLE_NOTE_LANE_ENDED } = require('../lib/program/followup-sweep');
const { recordReport } = require('../lib/program/report');
const { pushCoveredByGrant } = require('../lib/program/push-guard');

const AT_MS = Date.parse('2026-12-05T10:00:00.000Z');
const AT = new Date(AT_MS).toISOString();
const EM_SESSION = 'sess-em-no-action';
const LANE_SESSION = 'sess-tl-no-action';
const OTHER_SESSION = 'sess-lane-alone';
const SHA = 'ca3ad991f56ba65ff9f03b02f7a354e8bca5fae2';
const REMOTE = 'git@github.com:exokor/memda.git';
const REF = 'refs/heads/main';
// The literal sentence — the one sentence `ownerQuestionBlock` must end with.
const R5_LINE = "Restate these to the owner at the end of this turn. When the owner answers, close it with memda_owner_question_close state 'answered'. If one needs no owner action (a grant or ruling already covers it, or the work is done), close it with state 'withdrawn', no_owner_action true and the reason, and do not mention it to the owner.";
// The sentence APPENDED to the line above, verbatim.
const R5_NEVER_DISMISS = ' Never ask the owner to dismiss a question: if it no longer applies, withdraw it yourself.';
// The note a coverage withdraw carries.
const COVERED_NOTE = /^Covered by grant g_/;

const OPEN_DBS = [];
after(() => {
  for (const db of OPEN_DBS) db.close();
});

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
 * A program with an EM membership and a lane membership, a REAL follow-up record wired to a REAL
 * owner-question record — the shape lib/api/programs/parts/03-register.js builds.
 */
function world() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-no-action', title: 'No Action', emCtmSessionId: EM_SESSION, charterJson: '{}', createdAt: AT,
  }).id;
  mutate('programMemberUpsert', { ctmSessionId: EM_SESSION, programId, role: 'em', ticketId: null, joinedAt: AT });
  mutate('programMemberUpsert', { ctmSessionId: LANE_SESSION, programId, role: 'tl', ticketId: 'lane-no-action', joinedAt: AT });

  const clock = { ms: AT_MS };
  let questionsRef = null;
  const followups = createFollowups({
    store: mutate, now: () => clock.ms,
    ownerQuestions: () => questionsRef,
    emSessionOf: () => EM_SESSION,
    laneSlugFor: () => 'lane-no-action',
  });
  const questions = createOwnerQuestions({ store: mutate, db: () => db, nowMs: () => clock.ms, followups });
  questionsRef = questions;

  const w = {
    db, store, mutate, programId, followups, questions, clock,
    rows: () => db.prepare('SELECT * FROM owner_questions ORDER BY rowid ASC').all(),
    grantRows: () => db.prepare('SELECT * FROM program_grants ORDER BY rowid ASC').all(),
    createLane() {
      const ticketId = mutate('programLaneCreate', {
        programId, slug: 'lane-no-action', title: 'lane', laneClass: 'implementation', whySession: 'multi_wp',
        ctmSessionId: LANE_SESSION, createdAt: AT,
      }).ticket_id;
      mutate('programMemberUpsert', { ctmSessionId: LANE_SESSION, programId, role: 'tl', ticketId, joinedAt: AT });
      return ticketId;
    },
    /** Insert one grant row (the real schema, the real columns). */
    grant({ id = 'g_sample0000000001', target = { remote_url: REMOTE, ref: REF, standing: true }, state = 'active', expiresAt = new Date(AT_MS + 6 * 3600e3).toISOString(), maxUses = 20, consumedUses = 0 } = {}) {
      db.prepare(`INSERT INTO program_grants
        (id, program_id, grantee_session_id, requested_by, action, target_json, quote, state, attestation_json, expires_at, max_uses, consumed_uses, result_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'git_push', ?, '', ?, NULL, ?, ?, ?, NULL, ?, ?)`)
        .run(id, programId, `program:${programId}`, EM_SESSION, JSON.stringify(target), state, expiresAt, maxUses, consumedUses, AT, AT);
      return id;
    },
    sweep() {
      return createFollowupSweep({
        store: mutate, db: () => db, followups, enqueueProgramEvent: async () => {},
        now: () => clock.ms, emTargetFor: () => EM_SESSION,
      });
    },
  };
  return w;
}

/** A `ready` report carrying `push` (canonicalized by the real core), through the real report path. */
function reportReady(w, ticketId, push = { remote_url: REMOTE, ref: REF, sha: SHA }) {
  return recordReport(
    { ctmSessionId: LANE_SESSION, state: 'ready', summary: 'ready to push', push },
    { db: w.db, mutate: w.mutate, now: () => new Date(AT), followups: w.followups },
  );
}

// =============================================================================================
// The no-action withdraw and its caller rule
// =============================================================================================

test('a no_owner_action withdraw closes the question and drops the follow-up owner flag (the follow-up stays open)', async () => {
  const w = world();
  const filed = await w.followups.add({ programId: w.programId, sourceKind: 'em', kind: 'push', text: 'push the release branch to origin' });
  assert.equal(filed.ok, true, JSON.stringify(filed));
  assert.match(filed.owner_question_id, /^oq_[0-9a-f]{16}$/, 'the hookup opened one question');
  assert.equal(Number((await w.followups.get({ id: filed.id })).needs_owner), 1);

  const closed = await w.questions.close({
    callerSessionId: EM_SESSION, id: filed.owner_question_id, state: 'withdrawn', noOwnerAction: true,
    reason: 'an active grant already covers this push, so the owner need not be asked',
  });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(closed.question.state, 'withdrawn');
  assert.equal(closed.question.close_kind, 'no_owner_action', 'the WHY is recorded');

  const fu = await w.followups.get({ id: filed.id });
  assert.equal(fu.state, 'open', 'the item is NOT lost — it stays open as the EM/LT’s own work');
  assert.equal(Number(fu.needs_owner), 0, 'and it stops needing the owner');
  assert.equal(w.rows()[0].state, 'withdrawn');
  assert.equal(w.rows()[0].close_kind, 'no_owner_action');
});

test('a plain withdraw while the follow-up is open is still refused followup_open, and the rule names the flag', async () => {
  const w = world();
  const filed = await w.followups.add({ programId: w.programId, sourceKind: 'em', kind: 'push', text: 'push the release branch to origin' });

  const refused = await w.questions.close({
    callerSessionId: EM_SESSION, id: filed.owner_question_id, state: 'withdrawn', reason: 'the branch was dropped instead',
  });
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.code, 'followup_open');
  assert.match(String(refused.rule), /no_owner_action/, 'the refusal names the flag that unblocks it');
  assert.equal(w.rows()[0].state, 'open', 'nothing changed');
  assert.equal(Number((await w.followups.get({ id: filed.id })).needs_owner), 1);
});

test('the flag is refused with any state but withdrawn', async () => {
  const w = world();
  const filed = await w.followups.add({ programId: w.programId, sourceKind: 'em', kind: 'push', text: 'push the release branch to origin' });
  const bad = await w.questions.close({
    callerSessionId: EM_SESSION, id: filed.owner_question_id, state: 'answered', noOwnerAction: true, ownerWords: 'go',
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'invalid_request');
  assert.equal(bad.field, 'no_owner_action');
  assert.equal(w.rows()[0].state, 'open', 'the row was not closed');
});

test('the program’s current EM (≠ asker) may close; a TL of that program may not', async () => {
  const w = world();
  // A question asked by some OTHER session of the program (a lane that filed it itself).
  const opened = await w.questions.open({
    askerSessionId: OTHER_SESSION, programId: w.programId,
    question: 'Shall I push the release branch to origin now?',
    ask: 'Shall I push the release branch to origin now?', howToAnswer: 'Say go, or say what to change.',
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const qid = opened.question.id;

  // A TL is not the asker and not the program's EM: refused.
  const tl = await w.questions.close({ callerSessionId: LANE_SESSION, id: qid, state: 'withdrawn', noOwnerAction: true, reason: 'a grant already covers this push' });
  assert.equal(tl.ok, false, JSON.stringify(tl));
  assert.equal(tl.code, 'not_asker');
  assert.equal(w.rows()[0].state, 'open');

  // The program's CURRENT EM is the owner of the question and may close it.
  const em = await w.questions.close({ callerSessionId: EM_SESSION, id: qid, state: 'withdrawn', noOwnerAction: true, reason: 'a grant already covers this push' });
  assert.equal(em.ok, true, JSON.stringify(em));
  assert.equal(em.question.state, 'withdrawn');
  assert.equal(em.question.close_kind, 'no_owner_action');
});

test('a relinked program (EM changed hands) still has a closer — the CURRENT EM', async () => {
  const w = world();
  const opened = await w.questions.open({
    askerSessionId: OTHER_SESSION, programId: w.programId,
    question: 'Shall I push the release branch to origin now?',
    ask: 'Shall I push the release branch to origin now?', howToAnswer: 'Say go, or say what to change.',
  });
  // The program's EM changed hands.
  w.db.prepare('UPDATE programs SET em_ctm_session_id = ? WHERE id = ?').run('sess-em-new', w.programId);
  const byOld = await w.questions.close({ callerSessionId: EM_SESSION, id: opened.question.id, state: 'withdrawn', noOwnerAction: true, reason: 'a grant already covers this push' });
  assert.equal(byOld.ok, false, 'the old EM is no longer the owner');
  const byNew = await w.questions.close({ callerSessionId: 'sess-em-new', id: opened.question.id, state: 'withdrawn', noOwnerAction: true, reason: 'a grant already covers this push' });
  assert.equal(byNew.ok, true, JSON.stringify(byNew));
});

// =============================================================================================
// A covered ready push files needs_owner=0 and opens no question
// =============================================================================================

test('an active standing grant covering the push files the follow-up needs_owner=0 and opens NO question', async () => {
  await withFlag('1', async () => {
    const w = world();
    const ticketId = w.createLane();
    w.grant();
    await reportReady(w, ticketId);

    const open = await w.followups.list({ programId: w.programId, states: ['open'] });
    assert.equal(open.length, 1, 'the ready push filed one follow-up');
    assert.equal(open[0].source_kind, 'lane_ready_push');
    assert.equal(Number(open[0].needs_owner), 0, 'the grant covers it — no owner action needed');
    assert.equal(open[0].owner_question_id, null, 'so no question is linked');
    assert.equal(w.rows().length, 0, 'and the owner_questions row count is unchanged (none)');
  });
});

test('pushCoveredByGrant matches program-wide standing coverage AND the exact shape', () => {
  const w = world();
  w.grant({ id: 'g_standing', target: { remote_url: REMOTE, ref: REF, standing: true } });
  assert.deepEqual(
    pushCoveredByGrant({ db: w.db, programId: w.programId, remoteUrl: REMOTE, ref: REF, sha: SHA, now: AT_MS }),
    { covered: true, grant_id: 'g_standing', standing: true },
  );

  // A different ref is not covered by a standing grant.
  assert.equal(pushCoveredByGrant({ db: w.db, programId: w.programId, remoteUrl: REMOTE, ref: 'refs/heads/release', sha: SHA, now: AT_MS }).covered, false);
  // A different program is not covered.
  assert.equal(pushCoveredByGrant({ db: w.db, programId: 'prog-other', remoteUrl: REMOTE, ref: REF, sha: SHA, now: AT_MS }).covered, false);

  // An EXACT grant matches remote+ref+sha only.
  const w2 = world();
  w2.grant({ id: 'g_exact', target: { remote_url: REMOTE, ref: REF, sha: SHA } });
  assert.equal(pushCoveredByGrant({ db: w2.db, programId: w2.programId, remoteUrl: REMOTE, ref: REF, sha: SHA, now: AT_MS }).covered, true);
  assert.equal(pushCoveredByGrant({ db: w2.db, programId: w2.programId, remoteUrl: REMOTE, ref: REF, sha: 'f'.repeat(40), now: AT_MS }).covered, false);
});

test('with no grant, behaviour is unchanged — the follow-up needs the owner and a question opens', async () => {
  await withFlag('1', async () => {
    const w = world();
    const ticketId = w.createLane();
    await reportReady(w, ticketId);

    const open = await w.followups.list({ programId: w.programId, states: ['open'] });
    assert.equal(open.length, 1);
    assert.equal(Number(open[0].needs_owner), 1, 'no grant ⇒ the owner is still asked');
    assert.match(String(open[0].owner_question_id), /^oq_/, 'and the hookup opened the question');
    assert.equal(w.rows().length, 1);
  });
});

test('a revoked grant is not coverage — the owner is still asked', async () => {
  await withFlag('1', async () => {
    const w = world();
    const ticketId = w.createLane();
    w.grant({ state: 'revoked' });
    await reportReady(w, ticketId);
    const open = await w.followups.list({ programId: w.programId, states: ['open'] });
    assert.equal(Number(open[0].needs_owner), 1);
    assert.equal(w.rows().length, 1, 'a revoked grant opens the question as before');
  });
});

test('no grant use is consumed by the coverage read', async () => {
  await withFlag('1', async () => {
    const w = world();
    const ticketId = w.createLane();
    w.grant({ id: 'g_untouched', maxUses: 3, consumedUses: 0 });
    await reportReady(w, ticketId);

    const row = w.grantRows()[0];
    assert.equal(Number(row.consumed_uses), 0, 'is read-only: the use count is untouched');
    assert.equal(Number(row.max_uses), 3);
    // Even a direct read does not spend a use.
    pushCoveredByGrant({ db: w.db, programId: w.programId, remoteUrl: REMOTE, ref: REF, sha: SHA, now: AT_MS });
    assert.equal(Number(w.grantRows()[0].consumed_uses), 0);
  });
});

// =============================================================================================
// The sweep withdraws an already-open covered question
// =============================================================================================

test('one sweep tick withdraws the owner question of an already-open covered push (ask-opened shape)', async () => {
  await withFlag('1', async () => {
    const w = world();
    const ticketId = w.createLane();
    // The pre-fix state: a ready report filed the follow-up WITH its owner question (no grant yet).
    await reportReady(w, ticketId);
    let open = await w.followups.list({ programId: w.programId, states: ['open'] });
    assert.equal(Number(open[0].needs_owner), 1);
    const questionId = open[0].owner_question_id;
    assert.match(String(questionId), /^oq_/);
    assert.equal(w.rows().length, 1);
    // The owner then granted a standing go that already covers this push.
    w.grant({ id: 'g_sample0000000001' });

    const summary = await w.sweep().tick();
    assert.equal(summary.settled, 1, JSON.stringify(summary));

    const fu = await w.followups.get({ id: open[0].id });
    assert.equal(fu.state, 'open', 'the follow-up STAYS OPEN — keeps tracking it');
    assert.equal(Number(fu.needs_owner), 0, 'its owner flag dropped');

    const row = w.rows()[0];
    assert.equal(row.id, questionId);
    assert.equal(row.state, 'withdrawn');
    assert.equal(row.close_kind, 'no_owner_action');
    assert.match(String(row.close_note), COVERED_NOTE, 'the note names the covering grant');
    assert.match(String(row.close_note), /g_sample0000000001/);
  });
});

test('a revoked grant changes nothing', async () => {
  await withFlag('1', async () => {
    const w = world();
    const ticketId = w.createLane();
    await reportReady(w, ticketId);
    w.grant({ state: 'revoked' });

    const summary = await w.sweep().tick();
    assert.equal(summary.settled, 0, JSON.stringify(summary));
    assert.equal(w.rows()[0].state, 'open', 'the question is untouched');
    assert.equal(Number((await w.followups.get({ id: (await w.followups.list({ programId: w.programId }))[0].id })).needs_owner), 1);
  });
});

test('an expired grant changes nothing', async () => {
  await withFlag('1', async () => {
    const w = world();
    const ticketId = w.createLane();
    await reportReady(w, ticketId);
    w.grant({ expiresAt: new Date(AT_MS - 60_000).toISOString() });

    const summary = await w.sweep().tick();
    assert.equal(summary.settled, 0, JSON.stringify(summary));
    assert.equal(w.rows()[0].state, 'open');
  });
});

test('a grant whose target is a DIFFERENT ref changes nothing', async () => {
  await withFlag('1', async () => {
    const w = world();
    const ticketId = w.createLane();
    await reportReady(w, ticketId);
    w.grant({ target: { remote_url: REMOTE, ref: 'refs/heads/release', standing: true } });

    const summary = await w.sweep().tick();
    assert.equal(summary.settled, 0, JSON.stringify(summary));
    assert.equal(w.rows()[0].state, 'open');
  });
});

// =============================================================================================
// merge-queue — a push that lands through the MERGE QUEUE never asks the owner: a report that names the
// landing job only on a LATER report has its already-open question withdrawn by the next sweep tick.
// =============================================================================================

/** merge-queue fixture: a report with a push (unless `push:null`) AND (optionally) a landing job, at its own clock. */
function reportReadyWith(w, { push = { remote_url: REMOTE, ref: REF, sha: SHA }, landingJobId = null, state = 'ready', atMs = AT_MS } = {}) {
  return recordReport(
    { ctmSessionId: LANE_SESSION, state, summary: 'ready to push', push, landing_job_id: landingJobId },
    { db: w.db, mutate: w.mutate, now: () => new Date(atMs), followups: w.followups },
  );
}

test('merge-queue-a: a ready report that itself names a landing_job_id files needs_owner=0 and opens NO question', async () => {
  await withFlag('1', async () => {
    const w = world();
    w.createLane();
    await reportReadyWith(w, { landingJobId: 'job-0001' });

    const open = await w.followups.list({ programId: w.programId, states: ['open'] });
    assert.equal(open.length, 1, 'the ready push filed one follow-up');
    assert.equal(open[0].source_kind, 'lane_ready_push');
    assert.equal(Number(open[0].needs_owner), 0, 'merge-queue: the merge queue integrates it — no owner action needed');
    assert.equal(open[0].owner_question_id, null, 'so no question is linked');
    assert.equal(w.rows().length, 0, 'and no owner_questions row exists');
  });
});

test('merge-queue-a: a landing_job_id covers even when no grant does (and still consumes no grant use)', async () => {
  await withFlag('1', async () => {
    const w = world();
    w.createLane();
    // A grant that does NOT match this push — it must not be what drops the flag.
    w.grant({ id: 'g_other', target: { remote_url: REMOTE, ref: 'refs/heads/other', standing: true } });
    await reportReadyWith(w, { landingJobId: 'job-0001' });

    const open = await w.followups.list({ programId: w.programId, states: ['open'] });
    assert.equal(Number(open[0].needs_owner), 0);
    assert.equal(open[0].owner_question_id, null);
    assert.equal(w.rows().length, 0);
    assert.equal(Number(w.grantRows()[0].consumed_uses), 0, 'the coverage read is read-only');
  });
});

test('merge-queue-a: without a landing_job_id behaviour is unchanged — the owner is still asked', async () => {
  await withFlag('1', async () => {
    const w = world();
    w.createLane();
    await reportReadyWith(w, { landingJobId: null });
    const open = await w.followups.list({ programId: w.programId, states: ['open'] });
    assert.equal(Number(open[0].needs_owner), 1);
    assert.match(String(open[0].owner_question_id), /^oq_/);
    assert.equal(w.rows().length, 1);
  });
});

test('merge-queue-b: a later report naming a landing_job_id lets ONE sweep tick withdraw the open question', async () => {
  await withFlag('1', async () => {
    const w = world();
    w.createLane();
    // The live shape: the ready report filed the push and opened the question (no landing job yet).
    await reportReadyWith(w);
    let open = await w.followups.list({ programId: w.programId, states: ['open'] });
    assert.equal(Number(open[0].needs_owner), 1, 'the pre-fix state: the owner is asked');
    const questionId = open[0].owner_question_id;
    assert.match(String(questionId), /^oq_/);
    assert.equal(w.rows().length, 1);

    // An hour later the SAME lane reports the landing job the merge queue will use.
    await reportReadyWith(w, { push: null, landingJobId: 'job-0001', state: 'waiting', atMs: AT_MS + 3600e3 });

    const summary = await w.sweep().tick();
    assert.equal(summary.settled, 1, JSON.stringify(summary));

    const fu = await w.followups.get({ id: open[0].id });
    assert.equal(fu.state, 'open', 'the follow-up STAYS OPEN — the EM still owns the item');
    assert.equal(Number(fu.needs_owner), 0, 'its owner flag dropped');
    assert.equal(fu.owner_question_id, questionId, 'and the (now closed) question is still linked');

    const row = w.rows()[0];
    assert.equal(row.id, questionId);
    assert.equal(row.state, 'withdrawn');
    assert.equal(row.close_kind, 'no_owner_action');
    assert.match(String(row.close_note), /^lands through the merge queue \(landing job job-0001\); nobody needs to act\.$/);

    // Idempotent: a second tick has nothing left to do.
    const again = await w.sweep().tick();
    assert.equal(again.settled, 0, JSON.stringify(again));
  });
});

test('merge-queue-b: a later report WITHOUT a landing_job_id changes nothing', async () => {
  await withFlag('1', async () => {
    const w = world();
    w.createLane();
    await reportReadyWith(w);
    const open = await w.followups.list({ programId: w.programId, states: ['open'] });
    const questionId = open[0].owner_question_id;

    await reportReadyWith(w, { push: null, state: 'progress', atMs: AT_MS + 3600e3 });

    const summary = await w.sweep().tick();
    assert.equal(summary.settled, 0, JSON.stringify(summary));
    assert.equal(w.rows().find((r) => r.id === questionId).state, 'open', 'the owner is still asked');
    assert.equal(Number((await w.followups.get({ id: open[0].id })).needs_owner), 1);
  });
});

test('merge-queue-b: an EARLIER landing job does not count — only a report at/after the filing counts', async () => {
  await withFlag('1', async () => {
    const w = world();
    w.createLane();
    // A landing job was reported FIRST, then the push ready report (no landing job) filed the question.
    await reportReadyWith(w, { push: null, state: 'progress', landingJobId: 'job-old', atMs: AT_MS - 3600e3 });
    await reportReadyWith(w);
    const open = await w.followups.list({ programId: w.programId, states: ['open'] });
    const questionId = open[0].owner_question_id;
    assert.match(String(questionId), /^oq_/);

    const summary = await w.sweep().tick();
    assert.equal(summary.settled, 0, JSON.stringify(summary));
    assert.equal(w.rows().find((r) => r.id === questionId).state, 'open', 'an earlier landing job is not "later"');
  });
});

test('merge-queue-failure: an unreadable program_reports table leaves the question open and REPORTS the fault', async () => {
  await withFlag('1', async () => {
    const w = world();
    w.createLane();
    await reportReadyWith(w);
    const open = await w.followups.list({ programId: w.programId, states: ['open'] });
    const questionId = open[0].owner_question_id;

    const realPrepare = w.db.prepare.bind(w.db);
    const errors = [];
    const realError = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    w.db.prepare = (sql) => {
      if (/FROM program_reports/.test(String(sql))) throw new Error('SQLITE_CORRUPT: database disk image is malformed');
      return realPrepare(sql);
    };
    try {
      const summary = await w.sweep().tick();
      assert.equal(summary.settled, 0, JSON.stringify(summary));
    } finally {
      w.db.prepare = realPrepare;
      console.error = realError;
    }
    assert.equal(w.rows().find((r) => r.id === questionId).state, 'open', 'the owner is still asked (fail safe)');
    assert.equal(Number((await w.followups.get({ id: open[0].id })).needs_owner), 1, 'the flag is untouched');
    assert.ok(
      errors.some((line) => /landing reports unreadable: SQLITE_CORRUPT/.test(line)),
      `the fault is REPORTED, never swallowed: ${JSON.stringify(errors)}`,
    );
  });
});

test('merge-queue-guard: a row whose linked question is already answered is left alone', async () => {
  await withFlag('1', async () => {
    const w = world();
    w.createLane();
    await reportReadyWith(w);
    const open = await w.followups.list({ programId: w.programId, states: ['open'] });
    const questionId = open[0].owner_question_id;
    // The owner already answered — the question is closed.
    w.db.prepare("UPDATE owner_questions SET state = 'answered' WHERE id = ?").run(questionId);
    await reportReadyWith(w, { push: null, landingJobId: 'job-0001', state: 'progress', atMs: AT_MS + 3600e3 });

    const summary = await w.sweep().tick();
    assert.equal(summary.settled, 0, JSON.stringify(summary));
    assert.equal(w.rows().find((r) => r.id === questionId).state, 'answered', 'an answered question is not re-explained');
    assert.equal(Number((await w.followups.get({ id: open[0].id })).needs_owner), 1, 'and its flag is not touched');
  });
});

test('merge-queue-guard: a row that already has needs_owner=0 is not handled again', async () => {
  await withFlag('1', async () => {
    const w = world();
    w.createLane();
    await reportReadyWith(w, { landingJobId: 'job-0001' });
    const open = await w.followups.list({ programId: w.programId, states: ['open'] });
    assert.equal(Number(open[0].needs_owner), 0, 'merge-queue-a already dropped the flag at filing time');
    assert.equal(open[0].owner_question_id, null);

    const summary = await w.sweep().tick();
    assert.equal(summary.settled, 0, JSON.stringify(summary));
    assert.equal(w.rows().length, 0, 'and no question was ever opened');
  });
});

// =============================================================================================
// The block's last line, verbatim
// =============================================================================================

test('ownerQuestionBlock’s last line is the sentence, with the “never tell the owner to dismiss” clause appended', () => {
  const block = ownerQuestionBlock({
    questions: [{ id: 'oq_x', state: 'open', question: 'Shall I push?', ask: 'Push?', how_to_answer: 'Say go.', asked_at_ms: AT_MS }],
    pendingGrants: [], nowMs: AT_MS,
  });
  const lines = block.split('\n');
  // The literal sentence, verbatim, then the clause appended EXACTLY.
  assert.equal(lines[lines.length - 1], `${R5_LINE}${R5_NEVER_DISMISS}`);
  assert.ok(lines[lines.length - 1].startsWith(R5_LINE), 'the sentence is unchanged — the clause is a suffix');
});

// =============================================================================================
// The EM sees nothing after a no-action withdraw
// =============================================================================================

test('after a no_owner_action withdraw the EM has no open question and no restate line', async () => {
  const w = world();
  const filed = await w.followups.add({ programId: w.programId, sourceKind: 'em', kind: 'push', text: 'push the release branch to origin' });
  assert.equal(w.questions.openCount(EM_SESSION), 1, 'before: one open question is counted');

  const closed = await w.questions.close({
    callerSessionId: EM_SESSION, id: filed.owner_question_id, state: 'withdrawn', noOwnerAction: true,
    reason: 'a standing grant already covers this push, so nobody needs to act',
  });
  assert.equal(closed.ok, true, JSON.stringify(closed));

  assert.deepEqual(w.questions.listOpen(EM_SESSION), [], 'listOpen is empty');
  assert.deepEqual(w.questions.openSummary(EM_SESSION), [], 'openSummary is empty');
  assert.equal(w.questions.openCount(EM_SESSION), 0, 'openCount is 0');
  assert.equal(ownerQuestionBlock({ questions: w.questions.listOpen(EM_SESSION), pendingGrants: [] }), '', 'the next delivery carries no restate line');
});

// =============================================================================================
// The FAILURE path of every call this change adds — each one has to fail towards "the owner is
// still asked", never towards silence (a swallowed fault here would hide a broken coverage read).
// =============================================================================================

test('failure path: an unreadable grant table is NOT coverage (fail closed), and the fault is reported', () => {
  const w = world();
  w.grant();
  const broken = { prepare() { throw new Error('SQLITE_CORRUPT: database disk image is malformed'); } };
  const errors = [];
  const realError = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    assert.deepEqual(pushCoveredByGrant({ db: broken, programId: w.programId, remoteUrl: REMOTE, ref: REF, sha: SHA, now: AT_MS }), { covered: false });
    // A caller with no db, no program, or no target is "not covered" too — never a throw.
    assert.equal(pushCoveredByGrant({ db: null, programId: w.programId, remoteUrl: REMOTE, ref: REF, sha: SHA }).covered, false);
    assert.equal(pushCoveredByGrant({ db: w.db, programId: '   ', remoteUrl: REMOTE, ref: REF, sha: SHA }).covered, false);
    assert.equal(pushCoveredByGrant({}).covered, false);
  } finally {
    console.error = realError;
  }
  assert.equal(errors.length, 1, 'the unreadable table is REPORTED exactly once, never swallowed');
  assert.match(errors[0], /grant coverage read failed: SQLITE_CORRUPT/);
});

test('failure path: a fault dropping the linked follow-up flag never turns the close into a refusal', async () => {
  const w = world();
  const filed = await w.followups.add({ programId: w.programId, sourceKind: 'em', kind: 'push', text: 'push the release branch to origin' });
  // The follow-up write blows up AFTER the row is closed — the shape of a sqlite fault mid-write.
  const realPrepare = w.db.prepare.bind(w.db);
  const errors = [];
  const realError = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  w.db.prepare = (sql) => {
    if (/UPDATE program_followups/.test(String(sql))) throw new Error('SQLITE_BUSY: database is locked');
    return realPrepare(sql);
  };
  try {
    const closed = await w.questions.close({
      callerSessionId: EM_SESSION, id: filed.owner_question_id, state: 'withdrawn', noOwnerAction: true,
      reason: 'a standing grant already covers this push, so nobody needs to act',
    });
    assert.equal(closed.ok, true, 'the question is closed even though the follow-up write failed');
    assert.equal(w.rows()[0].state, 'withdrawn');
    assert.equal(w.rows()[0].close_kind, 'no_owner_action');
    assert.equal(Number(w.db.prepare('SELECT needs_owner FROM program_followups WHERE id = ?').get(filed.id).needs_owner), 1, 'the flag is untouched (the write never landed)');
  } finally {
    w.db.prepare = realPrepare;
    console.error = realError;
  }
  assert.equal(errors.length, 1, 'the dropped flag write is REPORTED');
  assert.match(errors[0], /could not drop the linked follow-up's owner flag: SQLITE_BUSY/);
});

test('failure path: the no-action reason keeps the same 10..300 bound, and the CTM-internal withdraw refuses a bad note', async () => {
  const w = world();
  const filed = await w.followups.add({ programId: w.programId, sourceKind: 'em', kind: 'push', text: 'push the release branch to origin' });
  const qid = filed.owner_question_id;

  const tooShort = await w.questions.close({ callerSessionId: EM_SESSION, id: qid, state: 'withdrawn', noOwnerAction: true, reason: 'short' });
  assert.equal(tooShort.ok, false);
  assert.equal(tooShort.code, 'invalid_request');
  assert.equal(tooShort.field, 'reason');
  const tooLong = await w.questions.close({ callerSessionId: EM_SESSION, id: qid, state: 'withdrawn', noOwnerAction: true, reason: 'x'.repeat(301) });
  assert.equal(tooLong.field, 'reason');

  // CTM's own close: an unknown id is `not_found`; a bad note is an argument error.
  const unknown = await w.questions.withdrawCovered({ id: 'oq_0000000000000000', note: 'covered by grant g_1' });
  assert.equal(unknown.code, 'not_found');
  assert.equal(unknown.field, 'question_id');
  const badNote = await w.questions.withdrawCovered({ id: qid, note: 'short' });
  assert.equal(badNote.code, 'invalid_request');
  assert.equal(badNote.field, 'note');
  assert.equal(w.rows()[0].state, 'open', 'every refusal leaves the question open for the owner');
});

test('failure path: the sweep\'s owner-question helpers answer (never throw) when the surface is missing or faulting', async () => {
  const w = world();
  // No owner-questions instance wired: the write is REFUSED with a code, never a throw into the pass.
  const bare = createFollowups({ store: w.mutate, now: () => AT_MS });
  assert.deepEqual(await bare.withdrawOwnerQuestion({ questionId: 'oq_1a2b3c4d5e6f7a8b', note: 'covered by grant g_1' }), { ok: false, code: 'unavailable' });
  assert.deepEqual(await bare.withdrawOwnerQuestion({ note: 'covered by grant g_1' }), { ok: false, code: 'unavailable' }, 'the missing surface is decided first');
  assert.equal(await bare.clearNeedsOwner({}), null, 'a flag write with no id is a no-op, not a crash');

  // A faulting surface is REPORTED and answered `failed`.
  const faulting = createFollowups({ store: w.mutate, now: () => AT_MS, ownerQuestions: () => ({ withdrawCovered: async () => { throw new Error('boom'); } }) });
  const errors = [];
  const realError = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    assert.deepEqual(await faulting.withdrawOwnerQuestion({ questionId: 'oq_1a2b3c4d5e6f7a8b', note: 'covered by grant g_1' }), { ok: false, code: 'failed' });
    assert.deepEqual(await w.followups.withdrawOwnerQuestion({} ), { ok: false, code: 'invalid_request' }, 'a real surface with no id refuses');
  } finally {
    console.error = realError;
  }
  assert.equal(errors.length, 1);
  assert.match(errors[0], /owner-question withdraw failed: boom/);
});

// =============================================================================================
// An ENDED asking lane withdraws its own owner questions, for EVERY program
// =============================================================================================

/** fixture: a follow-up whose owner question was asked by `asker`, linked and needing the owner.*/
async function laneQuestion(w, askerSessionId, text = 'push the release branch to origin') {
  const filed = await w.followups.add({ programId: w.programId, sourceKind: 'em', kind: 'push', text, needsOwner: false });
  assert.equal(filed.ok, true, JSON.stringify(filed));
  const opened = await w.questions.open({
    askerSessionId, programId: w.programId, followupId: filed.id,
    question: 'Shall I push the release branch to origin now?',
    ask: 'Shall I push the release branch to origin now?', howToAnswer: 'Say go, or say what to change.',
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  // The linked follow-up is open and needs the owner — the state drops when the question closes.
  w.db.prepare('UPDATE program_followups SET needs_owner = 1 WHERE id = ?').run(filed.id);
  return { filed, questionId: opened.question.id };
}

/** fixture: end a lane the way the store records it (`ended_json` set).*/
function endLane(w, ticketId) {
  return w.mutate('programLaneUpdate', { ticketId, endedJson: JSON.stringify({ at: AT, outcome: 'stopped' }), updatedAt: AT });
}

test('the sweep withdraws an open owner question whose asking lane has ENDED, and drops its linked needs_owner', async () => {
  const w = world();
  const ticketId = w.createLane(); // the lane bound to LANE_SESSION
  const { filed, questionId } = await laneQuestion(w, LANE_SESSION);
  endLane(w, ticketId);

  const summary = await w.sweep().tick();
  assert.equal(summary.settled, 1, JSON.stringify(summary));

  const row = w.rows()[0];
  assert.equal(row.id, questionId);
  assert.equal(row.state, 'withdrawn');
  assert.equal(row.close_kind, 'no_owner_action');
  assert.equal(row.close_note, 'The lane that asked this ended; nobody needs to act.');

  const fu = await w.followups.get({ id: filed.id });
  assert.equal(fu.state, 'open', 'the item stays open — the EM still owns the work');
  assert.equal(Number(fu.needs_owner), 0, 'the owner is out of the loop');
});

test('the sweep never withdraws a question asked by a program’s CURRENT EM, even when the EM’s own lane ended', async () => {
  const w = world();
  // A lane bound to the EM session itself, then ended.
  const emTicket = w.mutate('programLaneCreate', {
    programId: w.programId, slug: 'lane-em', title: 'em lane', laneClass: 'implementation', whySession: 'multi_wp',
    ctmSessionId: EM_SESSION, createdAt: AT,
  }).ticket_id;
  const { questionId } = await laneQuestion(w, EM_SESSION, 'push the release branch from the EM');
  endLane(w, emTicket);

  const summary = await w.sweep().tick();
  assert.equal(summary.settled, 0, JSON.stringify(summary));
  assert.equal(w.rows().find((r) => r.id === questionId).state, 'open', 'the EM’s own question is the EM’s to close');
});

test('the sweep never touches a question whose lane has NOT ended', async () => {
  const w = world();
  w.createLane(); // bound to LANE_SESSION; ended_json stays NULL
  const { questionId } = await laneQuestion(w, LANE_SESSION);

  const summary = await w.sweep().tick();
  assert.equal(summary.settled, 0, JSON.stringify(summary));
  assert.equal(w.rows().find((r) => r.id === questionId).state, 'open');
});

test('a CTM auto-settle of a follow-up (by ctm) also closes the owner question it opened', async () => {
  const w = world();
  const filed = await w.followups.add({ programId: w.programId, sourceKind: 'em', kind: 'push', text: 'push the release branch to origin' });
  const qid = filed.owner_question_id;
  assert.match(String(qid), /^oq_/, 'the hookup opened the question');

  const settled = await w.followups.settle({ programId: w.programId, id: filed.id, state: 'done', by: 'ctm', note: SETTLE_NOTE_LANE_ENDED });
  assert.equal(settled.ok, true, JSON.stringify(settled));

  const row = w.rows().find((r) => r.id === qid);
  assert.equal(row.state, 'withdrawn', 'CTM dismisses itself when it settles the follow-up');
  assert.equal(row.close_kind, 'no_owner_action');
  assert.equal(row.close_note, 'The lane that asked this ended; nobody needs to act.');
});

test('an EM’s own settle (by em) leaves the linked owner question open — that is not a CTM dismiss-self', async () => {
  const w = world();
  const filed = await w.followups.add({ programId: w.programId, sourceKind: 'em', kind: 'push', text: 'push the release branch to origin' });
  const qid = filed.owner_question_id;

  const settled = await w.followups.settle({ programId: w.programId, id: filed.id, state: 'waived', note: 'the branch was dropped instead' });
  assert.equal(settled.ok, true, JSON.stringify(settled));
  assert.equal(w.rows().find((r) => r.id === qid).state, 'open', 'the EM closes its own question on its own terms');
});

// =============================================================================================
// Never tell the owner to dismiss: the block and both skill templates only ever
// WITHDRAW a question themselves. A sentence that asks or invites the owner to dismiss is a bug.
// =============================================================================================

// The dismiss-invite regex. `Never ask/tell the owner to dismiss …` (the sanctioned negation) is stripped
// first, so the two sentences this change ADDS cannot trip their own scan.
const DISMISS_INVITE = /\b(you can|you may|you should|please|owner (can|should|may)|ask the owner to|tell the owner to)\s+dismiss\b/i;
function dismissInviteIn(text) {
  const scrubbed = String(text).replace(/\bnever\s+(ask|tell|instruct|invite)\s+(the\s+owner|them)\s+to\s+dismiss\b/gi, '');
  const found = scrubbed.match(DISMISS_INVITE);
  return found ? found[0] : null;
}

test('neither the owner-question block nor either skill template asks or invites the owner to dismiss', () => {
  const block = ownerQuestionBlock({
    questions: [{ id: 'oq_x', state: 'open', question: 'Shall I push?', ask: 'Push?', how_to_answer: 'Say dismiss to stop these reminders.', asked_at_ms: AT_MS }],
    pendingGrants: [], nowMs: AT_MS,
  });
  assert.equal(dismissInviteIn(block), null, 'ownerQuestionBlock never asks the owner to dismiss');
  // The sanction is present on the block's last line — the scan must see it and NOT flag it.
  assert.match(block, /Never ask the owner to dismiss a question: if it no longer applies, withdraw it yourself\.$/);

  for (const agent of ['claude', 'codex']) {
    const file = path.join(__dirname, '..', '..', 'agent', 'skills', '_templates', 'super-agent', 'templates', agent, 'SKILL.md');
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(dismissInviteIn(text), null, `${agent} SKILL.md never asks the owner to dismiss`);
    assert.match(text, /Never tell the owner to dismiss a question or that one no longer applies; withdraw it yourself/,
      `${agent} SKILL.md carries the "never tell the owner to dismiss" rule`);
  }
});

