'use strict';

// @test-inputs: ../lib/program/followups.js ../lib/program/owner-questions.js ../lib/program/followups-flag.js ../lib/program/program-ops.js ../lib/program/report.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/storage/program-followup-store.js ../lib/storage/program-owner-question-store.js ../lib/api/programs.js ../lib/api/programs/owner-question-program.js ../lib/api/programs/parts/02-handle-post.js ../lib/api/programs/parts/03-register.js

// THE OWNER-QUESTION HOOKUP.
//
//   * A needs-owner follow-up opens ONE owner question (asker = the program's EM, programId and
//     followupId set, ask one line ending "?"), and stores its id back on the follow-up.
//   * The open route fills `program_id` from the caller's own `program_members` row (role 'em').
//   * `dismissed` closes as `withdrawn` + `close_kind='owner_dismissed'` (owner words verified
//     exactly as `answered`) and moves the linked follow-up to `dismissed`; `answered` re-bases the
//     follow-up's clock and leaves it open; a `withdrawn` close is refused `followup_open` while the
//     linked follow-up is still open.
//   * A ready report carrying a push files one idempotent `push` follow-up with needs_owner=1.
//
// Tier: unit. In-memory better-sqlite3 through the REAL stores, the REAL program-ops laneEnd door, the
// REAL report core and the REAL owner-question HTTP door — no port, no child process, nothing written in
// the tree. process.env is touched only inside a body with a `finally` restore.

const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { test, after } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createFollowups } = require('../lib/program/followups');
const { createOwnerQuestions } = require('../lib/program/owner-questions');
const { emProgramIdFor } = require('../lib/api/programs/owner-question-program');
const { laneEnd } = require('../lib/program/program-ops');
const { recordReport } = require('../lib/program/report');
const programsApi = require('../lib/api/programs');

const AT_MS = Date.parse('2026-12-05T10:00:00.000Z');
const AT = new Date(AT_MS).toISOString();
const PROGRAM_ID = 'prog-oq-hookup';
const EM_SESSION = 'sess-em-oq-hookup';
const LANE_SESSION = 'sess-tl-oq-hookup';
const SHA = 'ca3ad991f56ba65ff9f03b02f7a354e8bca5fae2';
// The how-to-answer, verbatim: the hookup carries.
const HOW_TO_ANSWER = 'Say go (or what to change), or say dismiss to stop these reminders.';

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
 * A program with an EM membership row and a lane membership row, a follow-up record wired to a REAL
 * owner-question record — the exact shape lib/api/programs/parts/03-register.js builds — and a stubbed
 * owner-evidence reader so a close can be verified without a transcript.
 */
function world({ evidence } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-oq-hookup', title: 'Owner Question Hookup', emCtmSessionId: EM_SESSION, charterJson: '{}', createdAt: AT,
  }).id;
  mutate('programMemberUpsert', { ctmSessionId: EM_SESSION, programId, role: 'em', ticketId: null, joinedAt: AT });
  mutate('programMemberUpsert', { ctmSessionId: LANE_SESSION, programId, role: 'tl', ticketId: 'lane-hookup', joinedAt: AT });

  const clock = { ms: AT_MS };
  const evidenceCalls = [];
  const reader = async (...args) => {
    evidenceCalls.push(args);
    if (typeof evidence === 'function') return evidence(...args);
    return evidence || { transcriptRows: [], programmaticSubmissions: [] };
  };

  let questionsRef = null;
  const followups = createFollowups({
    store: mutate, now: () => clock.ms,
    ownerQuestions: () => questionsRef,
    emSessionOf: () => EM_SESSION,
    laneSlugFor: () => 'lane-hookup',
  });
  const questions = createOwnerQuestions({
    store: mutate, db: () => db, nowMs: () => clock.ms, ownerEvidence: reader, followups,
  });
  questionsRef = questions;
  return {
    db, store, mutate, programId, followups, questions, clock, evidenceCalls,
    rows: () => db.prepare('SELECT * FROM owner_questions ORDER BY rowid ASC').all(),
  };
}

/** An evidence reader that finds ONE owner-typed row carrying `words`. */
const ownerSaid = (words) => () => ({
  transcriptRows: [{ text: words, at: new Date(AT_MS + 1000).toISOString(), provenance: 'human', row_ref: 'row-1' }],
  programmaticSubmissions: [],
});

// =============================================================================================
// A needs-owner follow-up opens exactly ONE linked owner question
// =============================================================================================

test('a needs-owner follow-up opens one owner question and stores its id back', async () => {
  const w = world();
  const filed = await w.followups.add({
    programId: w.programId, sourceKind: 'em', kind: 'push', text: 'push the release branch to origin',
  });
  assert.equal(filed.ok, true);
  assert.match(filed.owner_question_id, /^oq_[0-9a-f]{16}$/, 'the add returns the opened question id');

  const rows = w.rows();
  assert.equal(rows.length, 1, 'exactly one question — never two');
  const q = rows[0];
  assert.equal(q.id, filed.owner_question_id);
  assert.equal(q.asker_session_id, EM_SESSION, "the program's EM is the asker");
  assert.equal(q.program_id, w.programId, 'the program is set (the row stores it)');
  assert.equal(q.followup_id, filed.id, 'the follow-up link is stored (the row stores it)');
  assert.match(q.ask_text, /^Go for: push the release branch to origin\?$/, 'the ask, one line ending "?"');
  assert.equal(q.ask_text.includes('\n'), false);
  assert.ok(q.ask_text.length >= 12 && q.ask_text.length <= 200, 'the ask is 12..200 characters');
  assert.equal(q.question_text, 'push the release branch to origin\n(source: em)', 'the question is the text plus its source line');
  assert.equal(q.how_to_answer, HOW_TO_ANSWER, 'the how-to-answer, verbatim');
  assert.equal(q.state, 'open');

  const fu = await w.followups.get({ id: filed.id });
  assert.equal(fu.owner_question_id, filed.owner_question_id, 'the row carries the link too');

  // A follow-up filed from a LANE names that lane in the question's source line.
  const fromLane = await w.followups.add({
    programId: w.programId, sourceKind: 'lane_end', sourceTicketId: 'lane-hookup', kind: 'push', text: 'push the lane branch to origin',
  });
  const laneQ = w.rows().find((row) => row.id === fromLane.owner_question_id);
  assert.equal(laneQ.question_text, 'push the lane branch to origin\n(from lane lane-hookup)');
});

test('a long, multi-line follow-up text still yields a valid one-line ask', async () => {
  const w = world();
  const filed = await w.followups.add({
    programId: w.programId, sourceKind: 'em', kind: 'go',
    text: `line one\nline two ${'padding '.repeat(40)}`,
  });
  assert.equal(filed.ok, true);
  const q = w.rows()[0];
  assert.equal(q.ask_text.includes('\n'), false, 'collapsed to one line');
  assert.ok(q.ask_text.length <= 200, `ask is at most 200 chars: ${q.ask_text.length}`);
  assert.match(q.ask_text, /\?$/);
});

test('a non-owner kind (needs_owner false) opens no question', async () => {
  const w = world();
  const filed = await w.followups.add({
    programId: w.programId, sourceKind: 'em', kind: 'implement', text: 'refactor the loader for clarity',
  });
  assert.equal(filed.ok, true);
  assert.equal(filed.owner_question_id, null);
  assert.equal(w.rows().length, 0);
  assert.equal((await w.followups.get({ id: filed.id })).owner_question_id, null);
});

// =============================================================================================
// Safety: no EM session, or an unwired record, never throws
// =============================================================================================

test('a program with no EM session files the follow-up unlinked, never throwing', async () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', { slug: 'prog-no-em', title: 'No EM', emCtmSessionId: null, charterJson: '{}', createdAt: AT }).id;
  const followups = createFollowups({ store: mutate, now: () => AT_MS, ownerQuestions: () => ({ open: async () => ({ ok: true, question: { id: 'oq_x' } }) }), emSessionOf: () => null });
  const filed = await followups.add({ programId, sourceKind: 'em', kind: 'push', text: 'push the branch to origin now' });
  assert.equal(filed.ok, true);
  assert.equal(filed.owner_question_id, null, 'no EM session ⇒ no question, the record still stands');
  assert.equal((await followups.get({ id: filed.id })).owner_question_id, null);
});

test('an owner-questions open that throws leaves the follow-up unlinked', async () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', { slug: 'prog-throw', title: 'Throw', emCtmSessionId: EM_SESSION, charterJson: '{}', createdAt: AT }).id;
  const followups = createFollowups({
    store: mutate, now: () => AT_MS,
    ownerQuestions: () => ({ open: async () => { throw new Error('question store down'); } }),
    emSessionOf: () => EM_SESSION,
  });
  const filed = await followups.add({ programId, sourceKind: 'em', kind: 'push', text: 'push the branch to origin now' });
  assert.equal(filed.ok, true, 'the record write is not failed by the question hookup');
  assert.equal(filed.owner_question_id, null);
});

test('a SUPPRESSED owner-question open (the owner already dismissed that evidence) links nothing', async () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', { slug: 'prog-suppressed', title: 'Suppressed', emCtmSessionId: EM_SESSION, charterJson: '{}', createdAt: AT }).id;
  let opens = 0;
  const followups = createFollowups({
    store: mutate, now: () => AT_MS, emSessionOf: () => EM_SESSION,
    // The shape `owner-questions.js#open` returns for a same-evidence re-ask after an owner dismiss.
    ownerQuestions: () => ({ open: async () => { opens += 1; return { ok: true, reused: true, suppressed: 'owner_dismissed', question: { id: 'oq_dismissed' } }; } }),
  });
  const filed = await followups.add({ programId, sourceKind: 'lane_ready_push', kind: 'push', text: 'push the branch to origin now', sourceTicketId: 'ticket-1', sourceRef: 'sha-1' });
  assert.equal(filed.ok, true, 'the record write is not failed by the suppression');
  assert.equal(filed.owner_question_id, null, 'a suppressed open links nothing');
  assert.equal((await followups.get({ id: filed.id })).owner_question_id, null, 'and nothing is stored back');
  assert.equal(opens, 1, 'the suppressed first add did call open once');

  // The re-add of the SAME push: the store reuses the row and `add` opens NO question at all — a
  // suppressed answer is never cached as a link either way.
  const again = await followups.add({
    programId, sourceKind: 'lane_ready_push', kind: 'push', text: 'push the branch to origin now', sourceTicketId: 'ticket-1', sourceRef: 'sha-1',
  });
  assert.equal(again.reused, true, 'the same lane_ready_push follow-up is reused');
  assert.equal(again.owner_question_id, null, 'the re-add links nothing either');
  assert.equal(opens, 1, 'a reused row opens no second question');
});

// =============================================================================================
// `dismissed` moves the linked follow-up to dismissed
// =============================================================================================

test('a dismissed close is stored withdrawn/owner_dismissed and dismisses the follow-up', async () => {
  const words = 'stop, dismiss this, I do not want it';
  const w = world({ evidence: ownerSaid(words) });
  const filed = await w.followups.add({ programId: w.programId, sourceKind: 'em', kind: 'push', text: 'push the release branch to origin' });

  const closed = await w.questions.close({
    callerSessionId: EM_SESSION, id: filed.owner_question_id, state: 'dismissed', ownerWords: words,
  });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(closed.question.state, 'withdrawn', 'the stored state stays in the v70 CHECK set');
  assert.equal(closed.question.close_kind, 'owner_dismissed');

  const fu = await w.followups.get({ id: filed.id });
  assert.equal(fu.state, 'dismissed', 'the linked follow-up moved to dismissed');
  assert.equal(fu.settled_by, 'owner');
});

test('a dismissed close with unverifiable words is refused and changes nothing', async () => {
  const w = world({ evidence: { transcriptRows: [], programmaticSubmissions: [] } });
  const filed = await w.followups.add({ programId: w.programId, sourceKind: 'em', kind: 'push', text: 'push the release branch to origin' });
  const refused = await w.questions.close({
    callerSessionId: EM_SESSION, id: filed.owner_question_id, state: 'dismissed', ownerWords: 'not something the owner said',
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'owner_words_unverified');
  assert.equal((await w.followups.get({ id: filed.id })).state, 'open', 'the follow-up is untouched');
  assert.equal(w.rows()[0].state, 'open');
});

// =============================================================================================
// An `answered` close re-bases the follow-up and leaves it open
// =============================================================================================

test('an answered close resets the follow-up clock and leaves it open', async () => {
  const words = 'go ahead and push it';
  const w = world({ evidence: ownerSaid(words) });
  const filed = await w.followups.add({ programId: w.programId, sourceKind: 'em', kind: 'push', text: 'push the release branch to origin' });
  assert.equal((await w.followups.get({ id: filed.id })).clock_base_ms, AT_MS);

  w.clock.ms = AT_MS + 3600e3;
  const closed = await w.questions.close({
    callerSessionId: EM_SESSION, id: filed.owner_question_id, state: 'answered', ownerWords: words,
  });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(closed.question.state, 'answered');
  assert.equal(closed.question.close_kind, 'answered');

  const fu = await w.followups.get({ id: filed.id });
  assert.equal(fu.state, 'open', 'the follow-up is still open');
  assert.equal(fu.clock_base_ms, AT_MS + 3600e3, 'its clock re-based to the answer');
});

// =============================================================================================
// A `withdrawn` close is refused while the follow-up is open
// =============================================================================================

test('a withdrawn close is refused followup_open, then allowed once the follow-up is settled', async () => {
  const w = world();
  const filed = await w.followups.add({ programId: w.programId, sourceKind: 'em', kind: 'push', text: 'push the release branch to origin' });

  const refused = await w.questions.close({
    callerSessionId: EM_SESSION, id: filed.owner_question_id, state: 'withdrawn', reason: 'the branch was dropped instead',
  });
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.code, 'followup_open');
  assert.equal(w.rows()[0].state, 'open', 'the question stays open');

  await w.followups.settle({ programId: w.programId, id: filed.id, state: 'waived', note: 'the branch was dropped instead' });
  const ok = await w.questions.close({
    callerSessionId: EM_SESSION, id: filed.owner_question_id, state: 'withdrawn', reason: 'the branch was dropped instead',
  });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.question.state, 'withdrawn');
  assert.equal(ok.question.close_kind, 'withdrawn');
});

// =============================================================================================
// The wiring: a design lane ended with a push next_step opens ONE linked owner question
// =============================================================================================

test('lane_end with next_step {kind:push} files the follow-up AND opens its owner question', async () => {
  await withFlag('1', async () => {
    const w = world();
    const ticketId = w.store.mutate('programLaneCreate', {
      programId: w.programId, slug: 'lane-design', title: 'design lane', laneClass: 'design', whySession: 'multi_wp',
      scopeMd: 's', sourceMd: 'src', repoRoot: '/repo', ctmSessionId: LANE_SESSION, createdAt: AT, harness: 'claude-code',
      modelChoice: { model: 'opus-4-5', effort: 'high' },
    }).ticket_id;
    w.store.mutate('programMemberUpsert', { ctmSessionId: LANE_SESSION, programId: w.programId, role: 'tl', ticketId, joinedAt: AT });

    const deps = {
      db: w.db, mutate: w.mutate, now: () => new Date(AT),
      closeLaneRuntime: async () => ({ state: 'closed' }),
      evidenceReaders: { readOnMain: () => true },
      followups: w.followups, // wiring: the ONE shared instance, so the hookup is live here
    };
    const result = await laneEnd({
      callerSessionId: EM_SESSION, ticketId, outcome: 'completed', acceptUnverifiedReason: 'adopted for the record',
      nextStep: { kind: 'push', text: 'push the design branch and open the pull request' },
    }, deps);
    assert.equal(result.ok, true, JSON.stringify(result));

    const open = await w.followups.list({ programId: w.programId, states: ['open'] });
    assert.equal(open.length, 1, 'one open follow-up was filed');
    assert.equal(open[0].kind, 'push');
    assert.equal(open[0].needs_owner, 1);

    const rows = w.rows();
    assert.equal(rows.length, 1, 'exactly one owner question, opened by the hookup');
    assert.equal(rows[0].asker_session_id, EM_SESSION, "the program's EM asks");
    assert.equal(rows[0].program_id, w.programId);
    assert.equal(rows[0].followup_id, open[0].id, 'the question is linked to the filed follow-up');
    assert.equal(open[0].owner_question_id, rows[0].id, 'and the follow-up links back');
  });
});

// =============================================================================================
// A ready report carrying a push files ONE idempotent push follow-up
// =============================================================================================

test('a ready report with a push files one push follow-up; a repeat reuses it', async () => {
  await withFlag('1', async () => {
    const w = world();
    const ticketId = w.store.mutate('programLaneCreate', {
      programId: w.programId, slug: 'lane-hookup', title: 'lane', laneClass: 'implementation', whySession: 'multi_wp',
      ctmSessionId: LANE_SESSION, createdAt: AT,
    }).ticket_id;
    w.store.mutate('programMemberUpsert', { ctmSessionId: LANE_SESSION, programId: w.programId, role: 'tl', ticketId, joinedAt: AT });

    const deps = { db: w.db, mutate: w.mutate, now: () => new Date(AT), followups: w.followups };
    const push = { remote_url: 'git@example.com:org/repo.git', ref: 'refs/heads/main', sha: SHA };
    await recordReport({ ctmSessionId: LANE_SESSION, state: 'ready', summary: 'ready to push', push }, deps);

    let open = await w.followups.list({ programId: w.programId, states: ['open'] });
    assert.equal(open.length, 1, 'the ready push filed one follow-up');
    assert.equal(open[0].source_kind, 'lane_ready_push');
    assert.equal(open[0].source_ticket_id, ticketId);
    assert.equal(open[0].source_ref, SHA);
    assert.equal(open[0].kind, 'push');
    assert.equal(open[0].needs_owner, 1);
    assert.match(open[0].text, /once the owner says go\.$/);
    assert.equal(w.rows().length, 1, 'and its owner question was opened');

    // Idempotent on (ticket, sha): a repeat returns the SAME row and opens no second question.
    await recordReport({ ctmSessionId: LANE_SESSION, state: 'ready', summary: 'ready to push again', push }, deps);
    open = await w.followups.list({ programId: w.programId, states: ['open'] });
    assert.equal(open.length, 1, 'still exactly one follow-up');
    assert.equal(w.rows().length, 1, 'still exactly one owner question');
  });
});

// =============================================================================================
// The open route fills program_id from the caller's own membership row
// =============================================================================================

test('emProgramIdFor prefers an explicit id, else the caller\'s role-em membership', () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  db.exec('CREATE TABLE program_members (ctm_session_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, role TEXT NOT NULL, ticket_id TEXT, rulings_seen_version INTEGER DEFAULT 0, joined_at TEXT)');
  db.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id) VALUES (?, ?, ?, NULL)').run('sess-em', 'prog-1', 'em');
  db.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id) VALUES (?, ?, ?, ?)').run('sess-tl', 'prog-2', 'tl', 'lane-1');

  assert.equal(emProgramIdFor(db, 'sess-em', {}), 'prog-1', 'an EM membership supplies the program');
  assert.equal(emProgramIdFor(db, 'sess-tl', {}), null, 'a non-EM membership supplies nothing');
  assert.equal(emProgramIdFor(db, 'sess-stranger', {}), null, 'no membership ⇒ null');
  assert.equal(emProgramIdFor(db, 'sess-em', { program_id: 'prog-explicit' }), 'prog-explicit', 'an explicit program_id wins');
  assert.equal(emProgramIdFor(db, 'sess-em', { programId: 'prog-camel' }), 'prog-camel', 'the camelCase alias is honoured');
  assert.equal(emProgramIdFor(null, 'sess-em', {}), null, 'no handle ⇒ null, never a throw');
});

const ROUTE_TOKEN = 'oq-hookup-door-token';

function routeReq(payload, sessionId) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload || {}))]);
  req.method = 'POST';
  req.headers = { authorization: `Bearer ${ROUTE_TOKEN}` };
  if (sessionId) req.headers['x-ctm-session-id'] = sessionId;
  return req;
}

function routeRes() {
  return {
    status: 0, body: '',
    writeHead(status) { this.status = status; return this; },
    end(body) { this.body = String(body || ''); return this; },
  };
}

async function withDoorToken(fn) {
  const saved = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = ROUTE_TOKEN;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = saved;
  }
}

test('the open route fills program_id from the caller\'s EM membership row', async () => {
  const w = world();
  programsApi.configure({
    dbModule: {
      dbFor: () => w.db,
      getDomainDb: () => w.db,
      programStoreMutate: (op, args) => w.mutate(op, args),
      getSetting: () => null,
      setSetting: () => {},
    },
  });
  const handlers = programsApi._handlers();
  await withDoorToken(async () => {
    // No program_id in the body: the EM's own membership row supplies it.
    const res = routeRes();
    await handlers.handlePostOwnerQuestion(routeReq({
      ask: 'Shall I push the branch to main?',
      question: 'The branch is green; pushing to main is the last step.',
      how_to_answer: 'Say go, or say what to change.',
    }, EM_SESSION), res);
    assert.equal(res.status, 201, res.body);
    const body = JSON.parse(res.body);
    assert.equal(body.question.program_id, w.programId, 'filled from the caller\'s EM membership row');

    // A caller with no membership row leaves the column NULL, exactly as before.
    const stranger = routeRes();
    await handlers.handlePostOwnerQuestion(routeReq({
      ask: 'Shall I push the branch to main?',
      question: 'The branch is green; pushing to main is the last step.',
      how_to_answer: 'Say go, or say what to change.',
    }, 'sess-no-membership'), stranger);
    assert.equal(stranger.status, 201, stranger.body);
    assert.equal(JSON.parse(stranger.body).question.program_id, null);
  });
});
