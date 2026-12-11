'use strict';

// The EM Stop notice.
// Every fixture here is SYNTHETIC: invented slugs, session ids, report text and questions. No real
// session, report or transcript is used (rul_0123abcd0123abcd). Tier: unit — an in-memory program store,
// an explicit clock and an explicit `env`; no port, no process, no wall clock for a decision.

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const workerNotices = require('../lib/session-create/worker-notices');
const {
  emWaitStopNotice, stopNotices, noteToolEpoch, HEADER, HOLD_MS, _resetForTest,
} = require('../lib/program/em-wait-stop');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em-1';
const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();

/** A program whose EM is `EM`, through the REAL store (no hand-written DDL). */
function world({ title = 'example program', emCtmSessionId = EM, at = T0 } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-x', title, emCtmSessionId, charterJson: '{"goal_md":"go"}', createdAt: iso(at),
  }).id;
  return { db, mutate, programId };
}

/** A lane of `w`, with its own TL session. */
function lane(w, { slug = 'lane-alpha', session = 'sess-tl-1', at = T0 } = {}) {
  const ticketId = w.mutate('programLaneCreate', {
    programId: w.programId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: session, createdAt: iso(at),
  }).ticket_id;
  return { ticketId, session, slug };
}

/** One report row through the REAL store door. */
function report(w, l, { state = 'waiting', waitingOn = null, at = T0, summary = 'waiting' } = {}) {
  return w.mutate('programReportAppend', {
    ticketId: l.ticketId, ctmSessionId: l.session, state, summary, question: null, waitingOnJson: waitingOn, at: iso(at),
  });
}

/** An EM `lane.message` event row proving CTM spoke to the lane at `atMs`. */
function laneMessage(w, l, atMs) {
  return w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: l.session, kind: 'lane.message',
    payloadJson: JSON.stringify({ text: 'synthetic reply', from: EM }), nextRetryAtMs: atMs, createdAtMs: atMs,
  });
}

test.beforeEach(() => _resetForTest());

test('an unaddressed external wait renders the exact header and one line, oldest first', () => {
  const w = world();
  const a = lane(w, { slug: 'final-check', session: 'sess-tl-a', at: T0 - 10 * MIN });
  const b = lane(w, { slug: 'lane-beta', session: 'sess-tl-b', at: T0 });
  report(w, a, { waitingOn: { kind: 'external', url: 'https://example.invalid/jobs', check: 'example-box-1, example-box-2 resumed or relaunched' }, at: T0 - 42 * MIN });
  report(w, b, { waitingOn: { kind: 'external', url: 'https://example.invalid/other', check: 'probe the box' }, at: T0 - 7 * MIN });
  const notice = emWaitStopNotice(EM, { db: w.db, now: T0, env: {} });
  assert.equal(notice.receipt_id, null);
  assert.equal(notice.em_wait, true);
  assert.equal(notice.items.length, 2);
  const lines = notice.text.split('\n');
  assert.equal(lines[0], '[CTM] Lanes waiting on you (their EM). Act on each before ending your turn:');
  assert.equal(lines[0], HEADER);
  assert.equal(lines[1], '- final-check (example program) waiting 42m on external: "example-box-1, example-box-2 resumed or relaunched". Next: do it, or answer with memda_program_lane_message.');
  assert.equal(lines[2], '- lane-beta (example program) waiting 7m on external: "probe the box". Next: do it, or answer with memda_program_lane_message.');
  assert.equal(lines.length, 3);
  assert.deepEqual(notice.items.map((i) => i.kind), ['external', 'external']);
  assert.equal(notice.items[0].ticket_id, a.ticketId);
  assert.equal(notice.items[0].age_ms, 42 * MIN);
  assert.equal(notice.items[0].since, iso(T0 - 42 * MIN));
});

test('no lane is owed -> null (and a non-EM session, a non-waiting newest report, and a self-resolving wait all say null)', () => {
  const w = world();
  const l = lane(w);
  assert.equal(emWaitStopNotice(EM, { db: w.db, now: T0, env: {} }), null, 'a lane with no reports is not owed');
  report(w, l, { state: 'progress' });
  assert.equal(emWaitStopNotice(EM, { db: w.db, now: T0, env: {} }), null, 'a progress report is not a wait');
  report(w, l, { waitingOn: { kind: 'landing_job', id: 'job_1' }, at: T0 });
  assert.equal(emWaitStopNotice(EM, { db: w.db, now: T0, env: {} }), null, 'a landing_job wait is self-resolving');
  assert.equal(emWaitStopNotice('sess-someone-else', { db: w.db, now: T0, env: {} }), null, 'a session that is not this program\'s EM is untouched');
  report(w, l, { waitingOn: { kind: 'external', url: 'u', check: 'c' }, at: T0 });
  // AN ENDED lane is out of the board and out of this list.
  w.mutate('programLaneUpdate', { ticketId: l.ticketId, endedJson: JSON.stringify({ at: iso(T0), reason: 'done' }), updatedAt: iso(T0) });
  assert.equal(emWaitStopNotice(EM, { db: w.db, now: T0, env: {} }), null, 'an ended lane is not listed');
});

test('a session with no readable program store, and a missing db, answer null (never throw)', () => {
  const bare = new Database(':memory:');
  OPEN_DBS.push(bare);
  assert.equal(emWaitStopNotice(EM, { db: bare, now: T0, env: {} }), null);
  assert.equal(emWaitStopNotice(EM, { now: T0, env: {} }), null);
  assert.equal(emWaitStopNotice('', { db: bare, now: T0, env: {} }), null);
});

test('an EM lane.message at/after the wait addresses it, so the lane drops off the list', () => {
  const w = world();
  const l = lane(w);
  report(w, l, { waitingOn: { kind: 'external', url: 'u', check: 'c' }, at: T0 - 20 * MIN });
  assert.equal(emWaitStopNotice(EM, { db: w.db, now: T0, env: {} }).items.length, 1, 'unaddressed at first');
  laneMessage(w, l, T0 - 20 * MIN);
  assert.equal(emWaitStopNotice(EM, { db: w.db, now: T0, env: {} }), null, 'a message at `since` addresses it');
  // An OLDER message (before the wait began) does not.
  _resetForTest();
  const w2 = world();
  const l2 = lane(w2);
  laneMessage(w2, l2, T0 - 30 * MIN);
  report(w2, l2, { waitingOn: { kind: 'external', url: 'u', check: 'c' }, at: T0 - 20 * MIN });
  assert.equal(emWaitStopNotice(EM, { db: w2.db, now: T0, env: {} }).items.length, 1, 'a message BEFORE the wait is not an answer');
});

test('a settled question drops an `em` wait; an open one keeps it, and its text is rendered', () => {
  const w = world();
  const l = lane(w, { slug: 'lane-em' });
  w.mutate('programQuestionInsert', {
    id: 'q_synth_1', ticketId: l.ticketId, reportId: null, question: 'Resume the two workers?',
    defaultChoice: 'yes', blocking: true, blockingReason: 'outside_envelope', askedAt: iso(T0 - 12 * MIN), dueAt: iso(T0 - 2 * MIN),
  });
  report(w, l, { waitingOn: { kind: 'em', question_id: 'q_synth_1' }, at: T0 - 12 * MIN });
  const notice = emWaitStopNotice(EM, { db: w.db, now: T0, env: {} });
  assert.equal(notice.items.length, 1);
  assert.equal(notice.items[0].kind, 'em');
  assert.equal(notice.text.split('\n')[1],
    '- lane-em (example program) waiting 12m on em: "Resume the two workers?". Next: memda_program_lane_answer q_synth_1.');
  w.mutate('programQuestionSettle', { id: 'q_synth_1', state: 'answered', answer: 'yes', decidedBy: 'em', settledAt: iso(T0) });
  assert.equal(emWaitStopNotice(EM, { db: w.db, now: T0, env: {} }), null, 'a settled question addresses the em wait');
});

test('a worker wait renders the resume action for a foreign worker and is silent for one the lane owns', () => {
  const w = world();
  const l = lane(w, { slug: 'lane-worker' });
  w.db.exec('CREATE TABLE IF NOT EXISTS worker_sessions (ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT)');
  w.db.prepare("INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id) VALUES ('w-foreign-1', 'sess-other')").run();
  w.db.prepare("INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id) VALUES ('w-owned-1', ?)").run(l.session);
  report(w, l, { waitingOn: { kind: 'worker', ctm_session_id: 'w-foreign-1' }, at: T0 - 7 * MIN });
  const notice = emWaitStopNotice(EM, { db: w.db, now: T0, env: {} });
  assert.equal(notice.items.length, 1);
  assert.equal(notice.text.split('\n')[1],
    '- lane-worker (example program) waiting 7m on worker: "w-foreign-1". Next: memda_resume_worker w-foreig, or memda_program_lane_message.');
  // A worker whose recorded parent IS the lane's own session is the lane's to move, not the EM's.
  report(w, l, { waitingOn: { kind: 'worker', ctm_session_id: 'w-owned-1' }, at: T0 - 6 * MIN });
  assert.equal(emWaitStopNotice(EM, { db: w.db, now: T0, env: {} }), null, 'an owned worker is not EM-owed');
});

test('the EM list is FIRST and survives a second Stop — the worker-notice drain never consumes it', () => {
  const w = world();
  const l = lane(w, { slug: 'waiting-lane' });
  report(w, l, { waitingOn: { kind: 'external', url: 'u', check: 'do the thing' }, at: T0 - 5 * MIN });
  const original = workerNotices.stopUnreadNotice;
  workerNotices.stopUnreadNotice = () => ({ receipt_id: null, text: '3 worker reports are unread' });
  try {
    const first = stopNotices(EM, { db: w.db, now: T0, env: {} });
    assert.equal(first.length, 2, 'the EM notice and the worker notice');
    assert.equal(first[0].em_wait, true);
    assert.match(first[0].text, /waiting-lane/);
    assert.equal(first[1].text, '3 worker reports are unread', 'the worker notice is byte-for-byte the drained one');
    // Stop 2 — nothing was marked reminded, so the EM list is still first and still complete.
    const second = stopNotices(EM, { db: w.db, now: T0 + 60e3, env: {} });
    assert.equal(second.length, 2);
    assert.equal(second[0].em_wait, true);
    assert.match(second[0].text, /waiting-lane/);
  } finally {
    workerNotices.stopUnreadNotice = original;
  }
});

test('with no EM wait the list is exactly the worker notice; with neither notice it is empty', () => {
  const w = world();
  const original = workerNotices.stopUnreadNotice;
  workerNotices.stopUnreadNotice = () => null;
  try {
    assert.deepEqual(stopNotices(EM, { db: w.db, now: T0, env: {} }), []);
  } finally {
    workerNotices.stopUnreadNotice = original;
  }
});

test('the loop guard holds the list back after 3 tool-less Stops, writes one diagnostic, and re-arms on a tool call', () => {
  const w = world();
  const l = lane(w);
  report(w, l, { waitingOn: { kind: 'external', url: 'u', check: 'c' }, at: T0 - 5 * MIN });
  const seen = [];
  const record = (id, kind, extra) => seen.push({ id, kind, extra });
  const opts = { db: w.db, now: T0, env: {}, recordSessionDiagnostic: record };
  assert.ok(emWaitStopNotice(EM, opts), 'Stop 1 shows');
  assert.ok(emWaitStopNotice(EM, opts), 'Stop 2 shows');
  assert.equal(emWaitStopNotice(EM, opts), null, 'Stop 3 is held back');
  assert.equal(seen.length, 1, 'exactly one loop diagnostic');
  assert.equal(seen[0].kind, 'em-wait-stop-loop');
  assert.equal(seen[0].id, EM);
  // Still held, inside the window, with no tool call — and the hold writes NO further rows: the
  // diagnostic is written once, on the Stop where the hold STARTS, not on every held Stop.
  assert.equal(emWaitStopNotice(EM, { ...opts, now: T0 + MIN }), null);
  assert.equal(emWaitStopNotice(EM, { ...opts, now: T0 + 2 * MIN }), null);
  assert.equal(emWaitStopNotice(EM, { ...opts, now: T0 + 3 * MIN }), null);
  assert.equal(seen.length, 1, 'three more held Stops add no diagnostic');
  // A tool call re-arms at once.
  noteToolEpoch(EM, 4);
  assert.ok(emWaitStopNotice(EM, { ...opts, now: T0 + 2 * MIN }), 'a tool call re-arms the notice');
  // Or 10 minutes pass with no tool call.
  _resetForTest();
  assert.ok(emWaitStopNotice(EM, opts));
  assert.ok(emWaitStopNotice(EM, opts));
  assert.equal(emWaitStopNotice(EM, opts), null);
  assert.ok(emWaitStopNotice(EM, { ...opts, now: T0 + HOLD_MS }), 'the hold expires after 10 minutes');
});

test('the guard keys on ticket_id@since, so a CHANGED wait is a new set and shows at once', () => {
  const w = world();
  const l = lane(w);
  report(w, l, { waitingOn: { kind: 'external', url: 'u', check: 'first' }, at: T0 - 5 * MIN });
  const opts = { db: w.db, env: {}, recordSessionDiagnostic: () => {} };
  assert.ok(emWaitStopNotice(EM, { ...opts, now: T0 }));
  assert.ok(emWaitStopNotice(EM, { ...opts, now: T0 }));
  // A report of another state ENDS the run, so the next wait restamps `since`: a new set key, count 1.
  report(w, l, { state: 'progress', at: T0 + 30e3 });
  report(w, l, { waitingOn: { kind: 'external', url: 'u', check: 'second' }, at: T0 + 60e3 });
  assert.ok(emWaitStopNotice(EM, { ...opts, now: T0 + 120e3 }), 'a changed `since` is a new item set');
});

test('the switch off makes the notice and the list silent', () => {
  const w = world();
  const l = lane(w);
  report(w, l, { waitingOn: { kind: 'external', url: 'u', check: 'c' }, at: T0 - 5 * MIN });
  assert.equal(emWaitStopNotice(EM, { db: w.db, now: T0, env: { CTM_PROGRAM_EM_OWED_WAIT: '0' } }), null);
  assert.deepEqual(stopNotices(EM, { db: w.db, now: T0, env: { CTM_PROGRAM_EM_OWED_WAIT: '0' } }), []);
  assert.ok(emWaitStopNotice(EM, { db: w.db, now: T0, env: { CTM_PROGRAM_EM_OWED_WAIT: '1' } }), 'any other value is ON');
});

test('UNLISTED 1: the quoted check is clipped to 160 characters and inner whitespace is flattened', () => {
  const w = world();
  const l = lane(w);
  const long = `line one\n   line two ${'x'.repeat(300)}`;
  report(w, l, { waitingOn: { kind: 'external', url: 'https://example.invalid/x', check: long }, at: T0 });
  const line = emWaitStopNotice(EM, { db: w.db, now: T0, env: {} }).text.split('\n')[1];
  const quoted = /"([^"]*)"/.exec(line)[1];
  assert.ok(quoted.length <= 160, `quoted body is ${quoted.length} chars`);
  assert.ok(!/\n/.test(quoted) && !/  /.test(quoted), 'whitespace is flattened');
  assert.ok(quoted.endsWith('…'), 'a clipped body is marked with an ellipsis');
});

test('UNLISTED 2: an unreadable text source degrades to the url / the question id / the worker id, never a throw', () => {
  const w = world();
  const l = lane(w);
  // external with no `check` -> the url is the body
  report(w, l, { waitingOn: { kind: 'external', url: 'https://example.invalid/only-url' }, at: T0 });
  assert.match(emWaitStopNotice(EM, { db: w.db, now: T0, env: {} }).text, /"https:\/\/example\.invalid\/only-url"/);
  // em naming a question that was never filed -> the id is the body
  report(w, l, { waitingOn: { kind: 'em', question_id: 'q_missing' }, at: T0 });
  const line = emWaitStopNotice(EM, { db: w.db, now: T0, env: {} }).text.split('\n')[1];
  assert.match(line, /"q_missing"/);
  assert.match(line, /Next: memda_program_lane_answer q_missing\./);
});

test('UNLISTED 4: the ingress call site passes a dbModule — resolveProgramDb routes it, and a dead one answers null', () => {
  const w = world();
  const l = lane(w);
  report(w, l, { waitingOn: { kind: 'external', url: 'u', check: 'via module' }, at: T0 - MIN });
  assert.match(emWaitStopNotice(EM, { dbModule: { dbFor: () => w.db }, now: T0, env: {} }).text, /"via module"/);
  assert.equal(emWaitStopNotice(EM, { dbModule: { dbFor: () => { throw new Error('no core'); } }, now: T0, env: {} }), null);
  assert.equal(emWaitStopNotice(EM, { dbModule: {}, now: T0, env: {} }), null);
});

test('UNLISTED 3: two programs under the same EM are both listed, and lanes from another EM are not', () => {
  const w = world();
  const l1 = lane(w, { slug: 'lane-one' });
  report(w, l1, { waitingOn: { kind: 'external', url: 'u', check: 'one' }, at: T0 - 3 * MIN });
  const other = world({ title: 'other program' });
  const l2 = lane(other, { slug: 'lane-two' });
  report(other, l2, { waitingOn: { kind: 'external', url: 'u', check: 'two' }, at: T0 - 2 * MIN });
  assert.equal(emWaitStopNotice(EM, { db: w.db, now: T0, env: {} }).items.length, 1, 'only this database\'s program');
  assert.equal(emWaitStopNotice(EM, { db: other.db, now: T0, env: {} }).text.split('\n')[1].includes('other program'), true);
  // The two programs in ONE database both list under their shared EM.
  const both = new Database(':memory:');
  OPEN_DBS.push(both);
  const store = createProgramStore({ getCoreDb: () => both });
  const mutate = (op, args) => store.mutate(op, args);
  for (const [title, slug] of [['prog-a', 'lane-a'], ['prog-b', 'lane-b']]) {
    const programId = mutate('programCreate', { slug: title, title, emCtmSessionId: EM, createdAt: iso(T0) }).id;
    const ticketId = mutate('programLaneCreate', {
      programId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp', ctmSessionId: `sess-${slug}`, createdAt: iso(T0),
    }).ticket_id;
    mutate('programReportAppend', {
      ticketId, ctmSessionId: `sess-${slug}`, state: 'waiting', summary: 'w', waitingOnJson: { kind: 'external', url: 'u', check: slug }, at: iso(T0 - MIN),
    });
  }
  const notice = emWaitStopNotice(EM, { db: both, now: T0, env: {} });
  assert.equal(notice.items.length, 2);
  assert.match(notice.text, /lane-a \(prog-a\)/);
  assert.match(notice.text, /lane-b \(prog-b\)/);
});

// --- A `ready` lane is listed on the EM's Stop, first, with its age --------------
// Every fixture here is SYNTHETIC: invented slugs, session ids and report text (rul_0123abcd0123abcd).

test('a ready lane is listed FIRST with its age and blocks the EM Stop; the reminder rides after', () => {
  const w = world();
  const r = lane(w, { slug: 'lane-ready', session: 'sess-tl-r', at: T0 - 30 * MIN });
  const x = lane(w, { slug: 'lane-waiting', session: 'sess-tl-x', at: T0 - 20 * MIN });
  report(w, r, { state: 'ready', at: T0 - 25 * MIN, summary: 'synthetic hand-in' });
  report(w, x, { waitingOn: { kind: 'external', url: 'u', check: 'probe the box' }, at: T0 - 6 * MIN });
  const original = workerNotices.stopUnreadNotice;
  workerNotices.stopUnreadNotice = () => ({ receipt_id: null, text: '2 worker reports are unread' });
  try {
    const list = stopNotices(EM, { db: w.db, now: T0, env: {} });
    assert.equal(list.length, 2, 'the EM notice plus the unread reminder');
    assert.equal(list[0].em_wait, true, 'the EM item rides FIRST, before the reminder');
    const lines = list[0].text.split('\n');
    assert.equal(lines[0], HEADER);
    // Oldest `since` first: the ready lane (25m) precedes the external wait (6m).
    assert.equal(lines[1], '- lane-ready (example program) — ready for your review, 25m.');
    assert.equal(lines[2], '- lane-waiting (example program) waiting 6m on external: "probe the box". Next: do it, or answer with memda_program_lane_message.');
    assert.deepEqual(list[0].items.map((i) => i.kind), ['ready', 'external']);
    assert.equal(list[0].items[0].ticket_id, r.ticketId);
    assert.equal(list[0].items[0].age_ms, 25 * MIN);
  } finally {
    workerNotices.stopUnreadNotice = original;
  }
});

test('an EM message after the ready report drops it, and the same loop guard holds a ready set back', () => {
  const w = world();
  const r = lane(w, { slug: 'lane-ready', session: 'sess-tl-r' });
  report(w, r, { state: 'ready', at: T0 - 5 * MIN });
  assert.equal(emWaitStopNotice(EM, { db: w.db, now: T0, env: {} }).items.length, 1, 'owed at first');
  laneMessage(w, r, T0 - 5 * MIN);
  assert.equal(emWaitStopNotice(EM, { db: w.db, now: T0, env: {} }), null, 'an EM message after the ready report addresses it');
  // Loop guard applies to a ready set exactly as to a waiting set: held on the 3rd tool-less Stop.
  _resetForTest();
  const w2 = world();
  const r2 = lane(w2, { slug: 'lane-ready-2' });
  report(w2, r2, { state: 'ready', at: T0 - 5 * MIN });
  const opts = { db: w2.db, env: {}, recordSessionDiagnostic: () => {} };
  assert.ok(emWaitStopNotice(EM, { ...opts, now: T0 }), 'Stop 1 shows');
  assert.ok(emWaitStopNotice(EM, { ...opts, now: T0 }), 'Stop 2 shows');
  assert.equal(emWaitStopNotice(EM, { ...opts, now: T0 }), null, 'Stop 3 is held back');
});
