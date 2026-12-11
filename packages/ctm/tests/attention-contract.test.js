'use strict';

// @test-inputs: ../lib/attention.js ../lib/program/events.js ../lib/program/attention-sweeps.js ../lib/program/draft-screen.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/program/events/

// The attention primitive and its delivery.
//
// Tier: unit. The primitive is pure, so its tests are pure. Delivery is driven through the REAL
// entry points — createEventRouter over an in-memory SQLite handle with the real program store, and
// createAttentionSweeps over a temp landing root with the REAL readers (createLandingReads) — so the
// behaviour proven here is production's. No port is opened, no session exists, and every platform
// fact (submit, liveness, idle verdict, the clock) is a fake.
//
// The drain's idle gate and the landing sweep live here rather than in tests/program-events.test.js,
// which is at 1 483 of its 1 500-line file-size budget (lint/file-size.config.json#maxFileLines):
// growing it further would breach the cap, and this file's own harness is the same shape
// (world/makeRouter/eventRows).

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createEventRouter, NEXT_ACTION_ATTENTION } = require('../lib/program/events');
// The hold trace the router is wired with — imported here so the router tests prove the SAME object
// events-wiring.js builds, and the trace test can drive it alone.
const { createHoldTrace } = require('../lib/program/event-hold-trace');
// The screen confirmation of the DRAFT fact — the pure composer parser and the rate-limited check the
// drain asks for.
const { composerTextFromScreen, createDraftCheck, DRAFT_CHECK_MIN_GAP_MS } = require('../lib/program/draft-screen');
// The production factory — its readers are threaded in as opts because neither
// `_getHeadlessViewportText` nor `_providerIdFromCmd` is assigned on `S` (the wiring test proves it).
const { createComposerScreenCheck } = require('../lib/program/events-wiring');
// The real draft fact the drain gates on, driven from the raw path exactly as the drain tests need.
const { createOwnerHold } = require('../lib/owner-hold');
const { createAttentionSweeps, createLandingReads } = require('../lib/program/attention-sweeps');
const {
  ATTENTION_ACT_DEADLINE_MS, ATTENTION_PROGRAM_ID, NOTICE_SENTENCE,
  attentionId, buildAttention, attentionText,
} = require('../lib/attention');

const OPEN_DBS = [];
const TEMP_DIRS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

const EM = 'sess-em';
const LANE = 'sess-tl-1';
const T0 = 1_000_000;

// --- fixtures (the same shape tests/program-events.test.js uses) ----------------------------------

function world({ laneSessionId = LANE } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}',
    createdAt: '2026-11-05T00:00:00.000Z',
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane-one', title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: laneSessionId,
    waitingOnJson: null, createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  return { db, mutate, programId, ticketId };
}

function fakeClock(t = T0) {
  const clock = { t };
  clock.now = () => clock.t;
  clock.advance = (ms) => { clock.t += ms; return clock.t; };
  return clock;
}

function makeRouter({ db, mutate, clock, sessionAlive = () => true, isIdle = () => true, submit } = {}) {
  const calls = [];
  const router = createEventRouter({
    store: mutate,
    db,
    now: clock.now,
    sessionAlive,
    isIdle,
    submit: submit
      ? async (args) => { calls.push(args); return submit(args, calls.length); }
      : async (args) => { calls.push(args); return { ok: true }; },
  });
  return { router, calls };
}

function eventRows(db, where = '', params = []) {
  return db.prepare(`SELECT * FROM program_events ${where} ORDER BY id ASC`).all(...params);
}

async function tempLandingRoot() {
  const base = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctm-attention-'));
  TEMP_DIRS.push(base);
  const root = path.join(base, 'landing');
  await fs.promises.mkdir(path.join(root, 'jobs'), { recursive: true });
  return root;
}

// `rename` writes through a temp file and renames it into place — atomic, like the queue's own
// writer, and it moves the DIRECTORY's mtime too (a plain overwrite does not), which is what forces
// the next pass to read the file again.
async function writeJob(root, job, { rename = false } = {}) {
  const dir = path.join(root, 'jobs');
  const body = `${JSON.stringify(job, null, 2)}\n`;
  if (!rename) {
    await fs.promises.writeFile(path.join(dir, `${job.id}.json`), body);
    return;
  }
  const tmp = path.join(dir, `.${job.id}.${process.pid}.tmp`);
  await fs.promises.writeFile(tmp, body);
  await fs.promises.rename(tmp, path.join(dir, `${job.id}.json`));
}

function landingAttention(overrides = {}) {
  return buildAttention({
    session: LANE,
    source: 'landing',
    item: '01mjob',
    reason: 'conflict',
    detail: 'Landing job 01mjob (design/x) is HELD at position 3: it conflicts with main at 0badc0de.',
    next_step: 'merge main into the branch, resolve, then run land submit.',
    continues_when: 'the new tip is submitted',
    cause: 'deadbeef',
    ...overrides,
  });
}

// --- the primitive --------------------------------------------------------------------------------

test('attentionId is deterministic per (source, item, reason, cause)', () => {
  const base = { source: 'landing', item: 'j1', reason: 'conflict' };
  const id = attentionId(base);
  assert.match(id, /^att_[0-9a-f]{16}$/);
  assert.equal(attentionId({ ...base }), id, 'same holder, same id');
  assert.equal(attentionId({ ...base, cause: null }), id, 'a missing cause is the empty string');
  assert.equal(attentionId({ ...base, cause: '' }), id, 'an empty cause is the empty string');
  assert.notEqual(attentionId({ ...base, cause: 'tip-1' }), id, 'a different cause is a different hold');
  assert.notEqual(attentionId({ ...base, reason: 'gate_failed' }), id);
  assert.notEqual(attentionId({ ...base, source: 'ask' }), id);
  assert.notEqual(attentionId({ ...base, item: 'j2' }), id);
});

test('buildAttention fills the record, requires its fields, and refuses an unknown source', () => {
  const at = Date.parse('2026-11-11T09:00:00.000Z');
  const record = buildAttention({
    session: LANE, source: 'landing', item: 'j1', reason: 'conflict', detail: 'd', next_step: 'n', now: at,
  });
  assert.deepEqual(Object.keys(record), [
    'id', 'session', 'source', 'item', 'reason', 'detail', 'next_step', 'continues_when', 'raised_at',
  ]);
  assert.equal(record.raised_at, '2026-11-11T09:00:00.000Z');
  assert.equal(record.continues_when, null);
  assert.equal(record.id, attentionId({ source: 'landing', item: 'j1', reason: 'conflict', cause: undefined }));

  for (const field of ['session', 'source', 'item', 'reason', 'next_step']) {
    const args = {
      session: LANE, source: 'landing', item: 'j1', reason: 'conflict', next_step: 'n',
    };
    args[field] = undefined;
    assert.throws(() => buildAttention(args), TypeError, `${field} is required`);
  }
  assert.throws(() => buildAttention({
    session: LANE, source: 'nope', item: 'j1', reason: 'conflict', next_step: 'n',
  }), TypeError, 'unknown source');
  // A release notice is a legal record.
  assert.equal(buildAttention({
    session: LANE, source: 'landing', item: 'j1', reason: 'released', detail: 'released', next_step: 'nothing',
  }).reason, 'released');
});

test('attentionText is the detail, the exact next step, the continues clause and the notice sentence', () => {
  const record = landingAttention();
  assert.equal(
    attentionText(record),
    `Landing job 01mjob (design/x) is HELD at position 3: it conflicts with main at 0badc0de.`
    + ' Next: merge main into the branch, resolve, then run land submit.'
    + ' It continues the new tip is submitted.'
    + ` ${NOTICE_SENTENCE}`,
  );
  assert.equal(attentionText(landingAttention({ continues_when: null })).includes('It continues'), false);
  // The release notice names no next step: there is nothing left to do.
  const released = buildAttention({
    session: LANE, source: 'landing', item: 'j1', reason: 'released', detail: 'Landing job j1 was released.', next_step: 'x',
  });
  assert.equal(attentionText(released), `Landing job j1 was released. ${NOTICE_SENTENCE}`);
  // The line is bounded: the detail shortens, the Next clause and the notice survive whole.
  const long = landingAttention({ detail: 'D'.repeat(5000) });
  const text = attentionText(long);
  assert.equal(text.length <= 1200, true, `bounded (${text.length})`);
  assert.ok(text.endsWith(` Next: ${long.next_step} It continues the new tip is submitted. ${NOTICE_SENTENCE}`));
});

// --- one row per attention id ---------------------------------------------------------------------

test('raiseAttention twice with the same id enqueues exactly ONE row under program session-notices', async () => {
  const w = world();
  const clock = fakeClock();
  const { router } = makeRouter({ db: w.db, mutate: w.mutate, clock });
  const record = landingAttention();
  assert.equal(ATTENTION_PROGRAM_ID, 'session-notices');

  const first = await router.raiseAttention(record);
  assert.equal(typeof first, 'number');
  const second = await router.raiseAttention(record);
  assert.equal(second, null, 'the same record is not a second fact');

  const rows = eventRows(w.db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'attention');
  assert.equal(rows[0].program_id, 'session-notices');
  assert.equal(rows[0].target_ctm_session_id, LANE);
  assert.equal(JSON.parse(rows[0].payload_json).id, record.id);
  assert.equal(router.hasAttention(LANE, record.id), true);
  assert.equal(router.hasAttention(LANE, 'att_nope'), false);
  assert.equal(router.hasAttention('sess-other', record.id), false);
});

// --- the dedup lookup is O(1), and the deadline reader is narrowed --------------------------------

test('hasAttention finds the row among 500 others with ONE LIMIT-1 lookup and never scans attentionRows', () => {
  const w = world();
  const clock = fakeClock();
  const record = landingAttention();
  const enqueueRaw = (target, payload) => w.mutate('programEventEnqueue', {
    programId: w.programId,
    targetCtmSessionId: target,
    kind: 'attention',
    payloadJson: JSON.stringify(payload),
    nextRetryAtMs: T0,
    createdAtMs: T0,
  });
  // 500 decoys: other targets and another source, every one of them still PENDING (so none of them
  // can escalate — the old implementation loaded and JSON-parsed all 501 rows on every call).
  for (let i = 0; i < 500; i += 1) {
    enqueueRaw(`sess-other-${i}`, { id: `att_decoy${i}`, session: `sess-other-${i}`, source: 'restore' });
  }
  const realRow = enqueueRaw(LANE, record);
  const decoyRow = eventRows(w.db, 'WHERE target_ctm_session_id = ?', ['sess-other-0'])[0];
  const { router } = makeRouter({ db: w.db, mutate: w.mutate, clock });

  // Count `prepare` calls: the lookup must be ONE query with `LIMIT 1`, and it must not be the
  // deadline reader's own `ORDER BY id ASC` scan.
  const statements = [];
  const original = w.db.prepare;
  w.db.prepare = function spy(text) { statements.push(String(text)); return original.call(this, text); };
  let found;
  let missing;
  try {
    found = router.hasAttention(LANE, record.id);
    missing = router.hasAttention(LANE, 'att_absent');
  } finally {
    delete w.db.prepare; // own-property shadow; the prototype's prepare comes back
  }
  assert.equal(found, true);
  assert.equal(missing, false);
  assert.equal(statements.length, 2, 'one lookup per call — never a scan of every attention row');
  for (const text of statements) {
    assert.match(text, /json_extract\(payload_json, '\$\.id'\) = \? LIMIT 1/);
    assert.doesNotMatch(text, /ORDER BY id ASC/); // attentionRows' shape, not this one
  }

  // The deadline sweep's reader is narrowed IN SQL to rows that can still escalate: 500 pending
  // decoys plus one pending landing row are all still in flight, so nothing is loaded.
  assert.equal(router.attentionRows().length, 0);
  // ... and once a landing row can escalate, the reader finds exactly it — a non-landing row in the
  // same state stays out.
  w.mutate('programEventSettle', { id: String(realRow.id), state: 'target_gone' });
  w.mutate('programEventSettle', { id: String(decoyRow.id), state: 'target_gone' });
  const rows = router.attentionRows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, Number(realRow.id));
  assert.equal(rows[0].state, 'target_gone');
  assert.equal(rows[0].payload.id, record.id);
});

// --- the rendered prompt --------------------------------------------------------------------------

test('the header reads [program notice], the line carries the record, and the closing line is the attention one', async () => {
  const w = world();
  const clock = fakeClock();
  const { router, calls } = makeRouter({ db: w.db, mutate: w.mutate, clock });
  const record = landingAttention();
  await router.raiseAttention(record);
  assert.equal((await router.drainOnce({ owner: 'a' })).delivered, 1);

  assert.equal(calls.length, 1);
  const lines = calls[0].text.split('\n');
  assert.equal(lines[0], '[program notice] 1 update');
  assert.equal(lines[1], `- ${attentionText(record)}`);
  assert.ok(lines[1].includes('Landing job 01mjob'), 'the item is named');
  assert.ok(lines[1].includes('Next: merge main into the branch'), 'the exact next step is named');
  assert.ok(lines[1].includes('It continues the new tip is submitted.'), 'the continues clause is named');
  assert.ok(lines[1].includes(NOTICE_SENTENCE), 'never owner approval');
  assert.equal(lines[2], NEXT_ACTION_ATTENTION);
  assert.equal(lines[2], 'Next: do the step each notice names; the held work continues when you do.');
  assert.equal(eventRows(w.db)[0].state, 'delivered');
});

// --- the drain's idle gate ------------------------------------------------------------------------

test('a busy target keeps the attention pending (target_busy); the idle target gets it', async () => {
  const w = world();
  const clock = fakeClock();
  const { router, calls } = makeRouter({ db: w.db, mutate: w.mutate, clock, isIdle: () => false });
  await router.raiseAttention(landingAttention());

  const busy = await router.drainOnce({ owner: 'a' });
  assert.equal(busy.pending, 1);
  assert.equal(calls.length, 0, 'mid-turn delivery is unproven');
  const row = eventRows(w.db)[0];
  assert.equal(row.state, 'pending');
  assert.equal(row.last_error, 'target_busy');

  const idle = makeRouter({ db: w.db, mutate: w.mutate, clock, isIdle: () => true });
  clock.t = row.next_retry_at_ms;
  assert.equal((await idle.router.drainOnce({ owner: 'a' })).delivered, 1);
});

// --- the landing sweep ----------------------------------------------------------------------------

test('a job carrying attention raises exactly once across three ticks, even when the file is re-read', async () => {
  const w = world();
  const clock = fakeClock();
  const { router } = makeRouter({ db: w.db, mutate: w.mutate, clock });
  const root = await tempLandingRoot();
  const record = landingAttention();
  const job = { id: '01mjob', state: 'queued', branch: 'design/x', submittedBy: { session: LANE }, attention: record };
  const reads = createLandingReads({ getSession: () => ({ status: 'idle' }) }, { listSessions: () => [] });
  const sweeps = createAttentionSweeps({
    router, listLandingRoots: async () => [root],
    readJobAsync: reads.readJobAsync, hasLiveWatcher: reads.hasLiveWatcher, isSessionLive: reads.isSessionLive,
    now: clock.now,
  });

  const raised = [];
  for (let tick = 0; tick < 3; tick += 1) {
    // An atomic re-write moves the directory watermark, so every tick really does re-read the file.
    await writeJob(root, job, { rename: true });
    raised.push(await sweeps.sweepLandingAttention());
  }
  assert.equal(eventRows(w.db).length, 1, 'one row for three ticks');
  assert.equal(typeof raised[0][0], 'number');
  assert.deepEqual(raised[1], [], 'a re-read of the same record adds nothing');
  assert.deepEqual(raised[2], []);
});

test('an unchanged jobs directory is skipped — the second tick never calls readdir', async () => {
  const w = world();
  const clock = fakeClock();
  const { router } = makeRouter({ db: w.db, mutate: w.mutate, clock });
  const root = await tempLandingRoot();
  await writeJob(root, { id: '01mjob', state: 'queued', submittedBy: { session: LANE }, attention: landingAttention() });
  const reads = createLandingReads({ getSession: () => ({ status: 'idle' }) }, { listSessions: () => [] });
  const sweeps = createAttentionSweeps({
    router, listLandingRoots: async () => [root],
    readJobAsync: reads.readJobAsync, hasLiveWatcher: reads.hasLiveWatcher, isSessionLive: reads.isSessionLive,
    now: clock.now,
  });

  const realReaddir = fs.promises.readdir;
  let readdirCalls = 0;
  fs.promises.readdir = (...args) => { readdirCalls += 1; return realReaddir.apply(fs.promises, args); };
  try {
    await sweeps.sweepLandingAttention();
    assert.equal(readdirCalls, 1, 'the first pass reads the directory');
    await sweeps.sweepLandingAttention();
    assert.equal(readdirCalls, 1, 'an untouched directory is not read again');
    assert.equal(eventRows(w.db).length, 1);
  } finally {
    fs.promises.readdir = realReaddir;
  }
});

test('a terminal job with a LIVE watcher pid raises nothing; a non-live submitter raises nothing', async () => {
  const w = world();
  const clock = fakeClock();
  const { router } = makeRouter({ db: w.db, mutate: w.mutate, clock });
  const root = await tempLandingRoot();
  const job = { id: '01mjob', state: 'landed', branch: 'design/x', submittedBy: { session: LANE } };
  await writeJob(root, job);
  await fs.promises.mkdir(path.join(root, 'watchers'), { recursive: true });
  await fs.promises.writeFile(path.join(root, 'watchers', `01mjob.${LANE}.pid`), `${process.pid}\n`);

  const liveSession = createLandingReads({ getSession: () => ({ status: 'idle' }) }, { listSessions: () => [] });
  const watched = createAttentionSweeps({
    router, listLandingRoots: async () => [root],
    readJobAsync: liveSession.readJobAsync, hasLiveWatcher: liveSession.hasLiveWatcher, isSessionLive: liveSession.isSessionLive,
    now: clock.now,
  });
  assert.deepEqual(await watched.sweepLandingAttention(), [], 'the live watcher delivers the outcome itself');
  assert.equal(eventRows(w.db).length, 0);

  // The watcher is gone (its pid is not a process), so the outcome notice is raised instead.
  await fs.promises.writeFile(path.join(root, 'watchers', `01mjob.${LANE}.pid`), '2147483647\n');
  const dead = createAttentionSweeps({
    router, listLandingRoots: async () => [root],
    readJobAsync: liveSession.readJobAsync, hasLiveWatcher: liveSession.hasLiveWatcher, isSessionLive: liveSession.isSessionLive,
    now: clock.now,
  });
  const raised = await dead.sweepLandingAttention();
  assert.equal(raised.length, 1);
  const row = eventRows(w.db)[0];
  assert.equal(row.kind, 'attention');
  assert.equal(row.state, 'pending');
  const payload = JSON.parse(row.payload_json);
  assert.equal(payload.reason, 'outcome:landed');
  assert.equal(payload.item, '01mjob');
  // The record carries the cause only inside its id (the deterministic key), never as a field.
  assert.equal(payload.id, attentionId({ source: 'landing', item: '01mjob', reason: 'outcome:landed', cause: undefined }));
  assert.match(attentionText(payload), /Landing job 01mjob \(design\/x\) landed\./);
  assert.match(attentionText(payload), /Next: continue your plan for the landed work\./);

  // A submitter that is not live hears nothing — there is no session to wake.
  const deadSession = createLandingReads({ getSession: () => null }, { listSessions: () => [] });
  const gone = createAttentionSweeps({
    router: makeRouter({ db: w.db, mutate: w.mutate, clock }).router,
    listLandingRoots: async () => [root],
    readJobAsync: deadSession.readJobAsync, hasLiveWatcher: deadSession.hasLiveWatcher, isSessionLive: deadSession.isSessionLive,
    now: clock.now,
  });
  assert.deepEqual(await gone.sweepLandingAttention(), []);
});

// --- the deadline sweep (the escalation DELIVERS; the writer only records it) -----------------------

test('an unacted delivered hold escalates once and is re-raised with the :escalated cause', async () => {
  const w = world();
  const clock = fakeClock();
  const { router } = makeRouter({ db: w.db, mutate: w.mutate, clock });
  const root = await tempLandingRoot();
  const record = landingAttention();
  await writeJob(root, {
    id: '01mjob', state: 'queued', branch: 'design/x', submittedBy: { session: LANE },
    attention: record, hold: { reason: 'conflict', attention_id: record.id },
  });
  const escalations = [];
  const reads = createLandingReads({ getSession: () => ({ status: 'idle' }) }, { listSessions: () => [] });
  const sweeps = createAttentionSweeps({
    router, listLandingRoots: async () => [root],
    readJobAsync: reads.readJobAsync, hasLiveWatcher: reads.hasLiveWatcher, isSessionLive: reads.isSessionLive,
    markHoldEscalated: async (r, jobId, args) => { escalations.push([r, jobId, args]); },
    now: clock.now,
  });

  await router.raiseAttention(record);
  await router.drainOnce({ owner: 'a' }); // the notice is delivered at T0
  assert.deepEqual(await sweeps.sweepAttentionDeadlines(), [], 'inside the deadline, nothing escalates');
  clock.advance(ATTENTION_ACT_DEADLINE_MS);
  const raised = await sweeps.sweepAttentionDeadlines();
  assert.equal(raised.length, 1);
  // The writer RECORDS the delivery beside the reason — the escalation itself is unchanged.
  // The record also names the HOLD it is about (`job.hold.reason`), so the wrong_cause check can
  // compare the escalation's cause with the job's own hold (the culprit hash).
  assert.deepEqual(escalations, [[root, '01mjob', { why: 'unacted', deliveredTo: 'owner', holdReason: 'conflict' }]]);
  const payload = JSON.parse(eventRows(w.db)[1].payload_json);
  assert.notEqual(payload.id, record.id, 'the escalated notice is a NEW deterministic id');
  assert.equal(payload.id, attentionId({ source: 'landing', item: '01mjob', reason: 'conflict', cause: ':escalated' }));
  // Escalated once: the next tick sees hold.escalated and adds nothing more.
  assert.deepEqual(await sweeps.sweepAttentionDeadlines(), []);
  assert.equal(eventRows(w.db).length, 2);
});

// The re-raise is for a session that can still act on the hold. The escalation itself is unchanged —
// it is the row's terminal record — but a target the platform does not call live is never sent a
// second notice for the same hold.
test('sweepAttentionDeadlines never re-raises to a NON-live target (it still escalates)', async () => {
  const w = world();
  const clock = fakeClock();
  const { router } = makeRouter({ db: w.db, mutate: w.mutate, clock });
  const root = await tempLandingRoot();
  const record = landingAttention();
  await writeJob(root, {
    id: '01mjob', state: 'queued', branch: 'design/x', submittedBy: { session: LANE },
    attention: record, hold: { reason: 'conflict', attention_id: record.id },
  });
  const escalations = [];
  // The liveness rule a dead session produces: `isSessionLive` answers false for every id.
  const dead = createLandingReads({ getSession: () => null }, { listSessions: () => [] });
  const sweeps = createAttentionSweeps({
    router, listLandingRoots: async () => [root],
    readJobAsync: dead.readJobAsync, hasLiveWatcher: dead.hasLiveWatcher, isSessionLive: dead.isSessionLive,
    markHoldEscalated: async (r, jobId, args) => { escalations.push([r, jobId, args]); },
    now: clock.now,
  });

  await router.raiseAttention(record);
  await router.drainOnce({ owner: 'a' }); // delivered at T0, to a session that is now gone
  clock.advance(ATTENTION_ACT_DEADLINE_MS);
  assert.deepEqual(await sweeps.sweepAttentionDeadlines(), [], 'no re-raise for a target that is not live');
  assert.deepEqual(
    escalations, [[root, '01mjob', { why: 'unacted', deliveredTo: 'owner', holdReason: 'conflict' }]], 'the escalation still happens',
  );
  assert.equal(eventRows(w.db).length, 1, 'the escalated notice was never enqueued');
  // A SECOND tick is the control: the hold is marked escalated now, so nothing more is written either way.
  clock.advance(ATTENTION_ACT_DEADLINE_MS);
  assert.deepEqual(await sweeps.sweepAttentionDeadlines(), []);
  assert.equal(eventRows(w.db).length, 1);
});

// ... and the live half of the same rule: the re-raise still happens for a session that can act on it.
test('the same hold re-raises for a LIVE target (the gate is the verdict, not the deadline)', async () => {
  const w = world();
  const clock = fakeClock();
  const { router } = makeRouter({ db: w.db, mutate: w.mutate, clock });
  const root = await tempLandingRoot();
  const record = landingAttention();
  await writeJob(root, {
    id: '01mjob', state: 'queued', branch: 'design/x', submittedBy: { session: LANE },
    attention: record, hold: { reason: 'conflict', attention_id: record.id },
  });
  const reads = createLandingReads({ getSession: () => ({ status: 'idle' }) }, { listSessions: () => [] });
  const sweeps = createAttentionSweeps({
    router, listLandingRoots: async () => [root],
    readJobAsync: reads.readJobAsync, hasLiveWatcher: reads.hasLiveWatcher, isSessionLive: reads.isSessionLive,
    markHoldEscalated: async () => {},
    now: clock.now,
  });
  await router.raiseAttention(record);
  await router.drainOnce({ owner: 'a' });
  clock.advance(ATTENTION_ACT_DEADLINE_MS);
  const raised = await sweeps.sweepAttentionDeadlines();
  assert.equal(raised.length, 1, 'a live session still hears its escalated hold');
  // The cause never rides as a field (the deterministic key), so the re-raise keys on the empty cause
  // plus `:escalated` — exactly what the deadline-sweep test above pins. The id is still a NEW one.
  const escalated = JSON.parse(eventRows(w.db)[1].payload_json);
  assert.equal(escalated.id, attentionId({ source: 'landing', item: '01mjob', reason: 'conflict', cause: ':escalated' }));
  assert.notEqual(escalated.id, record.id);
});

test('a target_gone attention escalates the hold with its own reason and delivers nothing', async () => {
  const w = world();
  const clock = fakeClock();
  const { router } = makeRouter({ db: w.db, mutate: w.mutate, clock, sessionAlive: () => false });
  const root = await tempLandingRoot();
  const record = landingAttention();
  await writeJob(root, {
    id: '01mjob', state: 'queued', branch: 'design/x', submittedBy: { session: LANE },
    attention: record, hold: { reason: 'conflict', attention_id: record.id },
  });
  await router.raiseAttention(record);
  assert.equal((await router.drainOnce({ owner: 'a' })).gone, 1);
  assert.equal(eventRows(w.db)[0].state, 'target_gone');

  const escalations = [];
  const reads = createLandingReads({ getSession: () => ({ status: 'idle' }) }, { listSessions: () => [] });
  const sweeps = createAttentionSweeps({
    router, listLandingRoots: async () => [root],
    readJobAsync: reads.readJobAsync, hasLiveWatcher: reads.hasLiveWatcher, isSessionLive: reads.isSessionLive,
    markHoldEscalated: async (r, jobId, args) => { escalations.push([r, jobId, args]); },
    now: clock.now,
  });
  assert.deepEqual(await sweeps.sweepAttentionDeadlines(), []);
  assert.deepEqual(escalations, [[root, '01mjob', { why: 'target_gone', deliveredTo: 'owner', holdReason: 'conflict' }]]);
  assert.equal(eventRows(w.db).length, 1, 'no re-delivery to a session that is gone');
});

// The escalation does NOT depend on the writer. It used to — `escalate()` began
// `if (!markHoldEscalated) return false;`, so a box without the writer skipped the escalation AND the
// re-raise, i.e. a hold nobody was ever told about. That was the bug, not the contract; and it is dead
// in production anyway (lib/program/events-wiring.js passes `loadMarkHoldEscalated()`, which
// lib/landing/queue ships). The writer's job is now to RECORD a delivery that already happened.
test('an absent escalation writer still DELIVERS — the writer records a delivery, it never gates it', async () => {
  const w = world();
  const clock = fakeClock();
  const { router } = makeRouter({ db: w.db, mutate: w.mutate, clock });
  const root = await tempLandingRoot();
  const record = landingAttention();
  await writeJob(root, { id: '01mjob', state: 'queued', submittedBy: { session: LANE }, attention: record, hold: { attention_id: record.id } });
  const reads = createLandingReads({ getSession: () => ({ status: 'idle' }) }, { listSessions: () => [] });
  const sweeps = createAttentionSweeps({
    router, listLandingRoots: async () => [root],
    readJobAsync: reads.readJobAsync, hasLiveWatcher: reads.hasLiveWatcher, isSessionLive: reads.isSessionLive,
    now: clock.now,
  });
  await router.raiseAttention(record);
  await router.drainOnce({ owner: 'a' });
  clock.advance(ATTENTION_ACT_DEADLINE_MS);
  const raised = await sweeps.sweepAttentionDeadlines();
  assert.equal(raised.length, 1, 'the escalation is DELIVERED with no writer to mark it');
  const escalated = JSON.parse(eventRows(w.db)[1].payload_json);
  assert.equal(escalated.id, attentionId({ source: 'landing', item: '01mjob', reason: 'conflict', cause: ':escalated' }));
  // No writer wrote `hold.escalated`, so this second tick is the pass's OWN once-only guard doing the
  // work — the escalation is delivered once, never once per tick.
  assert.deepEqual(await sweeps.sweepAttentionDeadlines(), []);
  assert.equal(eventRows(w.db).length, 2);
});

// --- tick integration -----------------------------------------------------------------------------

test('tickOnce runs the holder sweeps and replays their ids, and one failing sweep never stops the tick', async () => {
  const w = world();
  const clock = fakeClock();
  const calls = [];
  const router = createEventRouter({
    store: w.mutate, db: w.db, now: clock.now,
    sweeps: [
      async function sweepA() { calls.push('a'); return [7]; },
      async function sweepB() { calls.push('b'); throw new Error('boom'); },
      async function sweepC() { calls.push('c'); return [8, 9]; },
    ],
    submit: async () => ({ ok: true }),
  });
  const realError = console.error;
  const logged = [];
  console.error = (...args) => { logged.push(args.join(' ')); };
  let summary;
  try {
    summary = await router.tickOnce({ owner: 'a' });
  } finally {
    console.error = realError;
  }
  assert.deepEqual(calls, ['a', 'b', 'c'], 'every sweep runs, in order, whatever the one before did');
  assert.deepEqual(summary.swept, [7, 8, 9]);
  assert.equal(logged.length, 1, 'the failing sweep is REPORTED, not swallowed');
  assert.match(logged[0], /\[program-events\] sweepB sweep failed: boom/);
});

// --- no synchronous fs in the new modules ---------------------------------------------------------

test('lib/attention.js and lib/program/attention-sweeps.js contain no synchronous fs call', () => {
  for (const file of ['../lib/attention.js', '../lib/program/attention-sweeps.js']) {
    const text = fs.readFileSync(path.join(__dirname, file), 'utf8');
    assert.equal(/Sync\(/.test(text), false, `${file} must use async fs only`);
  }
});

// --- the hold/release trace. WHY: rows that sat `pending` for a long time and nothing named the
// gate that held them — `last_error` is cleared the moment the row is finally delivered. These pin the
// two lines that make a hold attributable, and the once-per-(row, hold code) rule that keeps them from
// becoming a per-tick flood. Logs are captured by stubbing console.log for the duration of a drain,
// exactly as the tickOnce test above stubs console.error (node:test writes its own report to
// process.stdout, never through console.log).

test.describe('hold trace', () => {
  const HELD = '[program-events] held ';
  const RELEASED = '[program-events] released ';
  // A lane's blocking question, addressed to the program EM (a PUSH fact).
  const QUESTION = Object.freeze({
    ticket_id: 'lane-one', slug: 'lane-one', question_id: 'q1',
    question: 'May I merge?', default: null, blocking: true, blocking_reason: 'needs_em',
  });

  function enqueueRow(w, target = EM) {
    return Number(w.mutate('programEventEnqueue', {
      programId: w.programId, targetCtmSessionId: target, kind: 'lane.question',
      payloadJson: JSON.stringify(QUESTION), nextRetryAtMs: T0, createdAtMs: T0,
    }).id);
  }

  /**
   * The router under test, wired the way lib/program/events-wiring.js wires it: the trace is the
   * module's own createHoldTrace, fed the three gate readers off `control` and a `log` that collects
   * into `lines`. No console.log is stubbed — the sink is injected, exactly as production injects it.
   */
  function traceRouter({ w, clock, control, verdict = null }) {
    const calls = [];
    const lines = [];
    const deps = {
      store: w.mutate, db: w.db, now: clock.now, sessionAlive: () => true,
      isIdle: () => control.idle === true,
      draftOpen: () => control.draft === true,
      ownerHoldOf: () => control.hold === true,
      submit: async (args) => { calls.push(args); return { ok: true }; },
      holdTrace: createHoldTrace({
        verdictOf: verdict || (() => null),
        draftOpen: () => control.draft === true,
        ownerHoldOf: () => control.hold === true,
        log: (line) => lines.push(String(line)),
      }),
    };
    const router = createEventRouter(deps);
    // `n` drains, the clock advanced past the 60 s backoff between them, so every drain really re-claims
    // the row (the caller asserts the attempt count) — the dedup is then the trace's own rule rather than
    // an artefact of the row only ever being seen once. Returns the trace lines written during the call.
    async function drains(n) {
      const start = lines.length;
      for (let i = 0; i < n; i += 1) {
        await router.drainOnce({ owner: 'drain-a' });
        clock.advance(120_000);
      }
      return lines.slice(start);
    }
    return { router, calls, lines, drains };
  }

  test('createHoldTrace itself — one line per (row, code), a changed code logs again, released skips a never-held row', () => {
    const lines = [];
    const trace = createHoldTrace({ verdictOf: () => ({ status: 'busy', reason: 'waiting' }), log: (line) => lines.push(line) });
    const row = { id: 7, kind: 'lane.question', targetCtmSessionId: 'sess-em', attemptCount: 3, createdAtMs: 1000, lastError: 'target_busy' };

    trace.held([row], 'target_busy');
    trace.held([row], 'target_busy'); // same code — the second call must not add a line
    assert.equal(lines.length, 1, JSON.stringify(lines));
    trace.held([row], 'user_driving'); // a changed code is a new fact
    assert.equal(lines.length, 2, JSON.stringify(lines));

    // Release drops the dedupe entry, so the SAME (row, code) re-holds and logs again afterwards.
    trace.released([row], 'drain', 6000);
    assert.equal(lines.length, 3, JSON.stringify(lines));
    assert.equal(lines[2], '[program-events] released id=7 kind=lane.question target=sess-em channel=drain'
      + ' held_ms=5000 attempts=3 last_code=target_busy');
    trace.held([row], 'user_driving');
    assert.equal(lines.length, 4, JSON.stringify(lines));

    // A row delivered on its FIRST try (attemptCount === 0) was never held — its release is silent.
    const fresh = { id: 8, kind: 'lane.question', targetCtmSessionId: 'sess-em', attemptCount: 0, createdAtMs: 1, lastError: null };
    trace.released([fresh], 'inbox', 10);
    assert.equal(lines.length, 4, 'attemptCount 0 logs nothing');
  });

  test('a row held by isIdle()===false logs exactly ONE held line (code=target_busy) across 5 drains', async () => {
    const w = world();
    const clock = fakeClock();
    const control = { idle: false };
    const { drains, calls } = traceRouter({
      w, clock, control, verdict: () => ({ status: 'needs_you', reason: 'waiting:approval' }),
    });
    const id = enqueueRow(w);

    const lines = await drains(5);
    const held = lines.filter((line) => line.startsWith(HELD));
    assert.equal(held.length, 1, `one line per (row, code), not one per drain: ${JSON.stringify(lines)}`);
    assert.equal(held[0], `[program-events] held id=${id} kind=lane.question target=sess-em code=target_busy`
      + ' verdict=needs_you/waiting:approval draft=false hold=false');
    assert.equal(calls.length, 0, 'a held row is never submitted');
    const row = eventRows(w.db)[0];
    assert.equal(row.state, 'pending');
    assert.equal(row.last_error, 'target_busy');
    assert.equal(row.attempt_count, 5, 'all five drains really re-claimed and re-held the row');
  });

  test('the same row then held as user_driving logs one MORE held line (the hold code changed)', async () => {
    const w = world();
    const clock = fakeClock();
    const control = { idle: false };
    const { drains } = traceRouter({ w, clock, control, verdict: () => ({ status: 'idle', reason: 'idle:hook' }) });
    const id = enqueueRow(w);

    const busy = (await drains(2)).filter((line) => line.startsWith(HELD));
    assert.equal(busy.length, 1);
    assert.match(busy[0], / code=target_busy verdict=idle\/idle:hook draft=false hold=false$/);

    // The owner starts typing into the EM's prompt: the stronger owner gate now holds the row.
    control.idle = true;
    control.draft = true;
    const held = (await drains(2)).filter((line) => line.startsWith(HELD));
    assert.equal(held.length, 1, 'a changed hold code is a new fact — logged once, not once per drain');
    assert.equal(held[0], `[program-events] held id=${id} kind=lane.question target=sess-em code=user_driving`
      + ' verdict=idle/idle:hook draft=true hold=false');
  });

  test('delivering a held row logs one released line (channel=drain); a first-try row logs none', async () => {
    const w = world();
    const clock = fakeClock();
    const control = { idle: true, draft: true };
    const { drains, calls } = traceRouter({ w, clock, control, verdict: () => ({ status: 'idle', reason: 'idle:hook' }) });
    const id = enqueueRow(w);

    const held = (await drains(3)).filter((line) => line.startsWith(HELD));
    assert.equal(held.length, 1, 'held three times, logged once');
    assert.equal(calls.length, 0);

    control.draft = false; // the owner cleared the prompt, so the row is deliverable again
    const delivered = await drains(1);
    const released = delivered.filter((line) => line.startsWith(RELEASED));
    assert.equal(released.length, 1, JSON.stringify(delivered));
    assert.equal(released[0], `[program-events] released id=${id} kind=lane.question target=sess-em channel=drain`
      + ' held_ms=360000 attempts=3 last_code=user_driving');
    assert.equal(calls.length, 1, 'the row went out exactly once');
    assert.equal(eventRows(w.db)[0].state, 'delivered');

    // Control: a row delivered on its FIRST try (attemptCount === 0) was never held — nothing is logged.
    const freshId = enqueueRow(w);
    const firstTry = await drains(1);
    assert.equal(firstTry.filter((line) => line.startsWith(RELEASED)).length, 0, JSON.stringify(firstTry));
    assert.equal(eventRows(w.db, 'WHERE id = ?', [freshId])[0].state, 'delivered');
  });

  test('a held row taken through takeInbox logs a released line with channel=inbox', async () => {
    const w = world();
    const clock = fakeClock();
    const control = { idle: false };
    const { router, drains, calls, lines } = traceRouter({ w, clock, control, verdict: () => ({ status: 'idle', reason: 'idle:hook' }) });
    const id = enqueueRow(w);
    assert.equal((await drains(2)).filter((line) => line.startsWith(HELD)).length, 1);

    const start = lines.length;
    const box = await router.takeInbox({ target: EM });
    assert.equal(box.count, 1);
    assert.equal(calls.length, 0, 'the inbox is its own channel, never the drain submit');
    const released = lines.slice(start).filter((line) => line.startsWith(RELEASED));
    assert.equal(released.length, 1, JSON.stringify(lines.slice(start)));
    assert.equal(released[0], `[program-events] released id=${id} kind=lane.question target=sess-em channel=inbox`
      + ' held_ms=240000 attempts=2 last_code=target_busy');
    assert.equal(eventRows(w.db)[0].state, 'delivered');
  });
});

// --- the draft screen check -----------------------------------------------------------------------
//
// The draft fact is opened by ANY raw byte, and the terminal itself — and the arrow/PageUp keys — send
// bytes the owner never typed. This is the SCREEN confirmation the drain asks for while it holds a row
// `user_driving`: at most once per 30 s per target, then the composer line decides. Empty -> the draft
// clears and the next tick delivers; text, a non-Claude provider or an unreadable screen -> the draft
// stands (fail closed).

test.describe('draft screen check', () => {
  test('composerTextFromScreen reads the LAST prompt row with a composer rule under it', () => {
    const C = 'claude-code';
    assert.equal(composerTextFromScreen(['❯', '────'], C), '');
    assert.equal(composerTextFromScreen(['❯ progress check', '────'], C), 'progress check');
    // The two production screens the parser must handle.
    assert.equal(composerTextFromScreen(['❯ progress check', '────────────────', '⏵⏵ auto mode on'], C), 'progress check');
    assert.equal(composerTextFromScreen(['❯', '────────────────', '⏵⏵ auto mode on'], C), '');
    // The LAST qualifying prompt row wins when an older one is still on screen above it — a prompt row
    // with no rule under it does not qualify.
    assert.equal(composerTextFromScreen(['❯ first', '────', '', '❯ second', '────'], C), 'second');
    assert.equal(composerTextFromScreen(['❯ old prompt', '────', '', '❯ unruled'], C), 'old prompt');
    // No prompt row -> null; a single-string viewport is split on '\n'.
    assert.equal(composerTextFromScreen(['⏵⏵ auto mode on'], C), null);
    assert.equal(composerTextFromScreen('❯ hello\n──────', C), 'hello');
    // Only Claude Code has this composer.
    assert.equal(composerTextFromScreen(['❯ progress check', '────'], 'codex'), null);
  });

  test('createDraftCheck reads at most once per 30 s per target; a different target is independent', async () => {
    let t = 0;
    const reads = [];
    const cleared = [];
    const check = createDraftCheck({
      readComposer: async (id) => { reads.push(id); return id === 'sess-empty' ? '' : 'half typed'; },
      clearDraft: (id) => { cleared.push(id); return true; },
      now: () => t,
    });
    for (let i = 0; i < 10; i += 1) { check('sess-a'); t += 3_000; } // ten requests over 29 s
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(DRAFT_CHECK_MIN_GAP_MS, 30_000);
    assert.equal(reads.filter((id) => id === 'sess-a').length, 1, 'one read for ten requests inside the window');

    check('sess-empty'); // a DIFFERENT target has its own window
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(reads, ['sess-a', 'sess-empty'], 'the second target was not rate-limited by the first');
    assert.deepEqual(cleared, ['sess-empty'], 'clearDraft runs only on the empty composer');

    t = 30_000; // the window has passed for sess-a
    check('sess-a');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(reads.filter((id) => id === 'sess-a').length, 2, 'past 30 s the target is read again');
  });

  test('a rejected readComposer is reported with the target id8 and never throws', async () => {
    const logged = [];
    const realError = console.error;
    console.error = (...args) => { logged.push(args.join(' ')); };
    try {
      const check = createDraftCheck({
        readComposer: async () => { throw new Error('screen gone'); },
        clearDraft: () => { throw new Error('must not run — the read never answered ""'); },
        now: () => 0,
      });
      assert.doesNotThrow(() => check('12345678-abcd'));
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      console.error = realError;
    }
    assert.equal(logged.length, 1, JSON.stringify(logged));
    assert.match(logged[0], /draft check failed target=12345678: screen gone/);
  });

  /**
   * The drain wired the way lib/program/events-wiring.js wires it: the draft fact off a REAL owner-hold,
   * and the composer screen check built from this module with the test's own clock and a fixed composer answer.
   */
  function draftRouter({ w, clock, hold, composer }) {
    const calls = [];
    const reads = [];
    const router = createEventRouter({
      store: w.mutate, db: w.db, now: clock.now, sessionAlive: () => true, isIdle: () => true,
      draftOpen: (id) => hold.draftOpen(id),
      ownerHoldOf: (id) => hold.get(id),
      submit: async (args) => { calls.push(args); return { ok: true }; },
      requestDraftCheck: createDraftCheck({
        readComposer: async (id) => { reads.push(id); return composer; },
        clearDraft: (id) => hold.clearDraft(id),
        now: clock.now,
      }),
    });
    return { router, calls, reads };
  }

  function pushRow(w, target = EM) {
    return Number(w.mutate('programEventEnqueue', {
      programId: w.programId, targetCtmSessionId: target, kind: 'lane.question',
      payloadJson: JSON.stringify({ ticket_id: 'lane-one', slug: 'lane-one', question_id: 'q1', question: 'May I merge?', blocking: true }),
      nextRetryAtMs: T0, createdAtMs: T0,
    }).id);
  }

  test('an EMPTY composer is confirmed — the draft clears and the next tick delivers', async () => {
    const w = world();
    const clock = fakeClock();
    const hold = createOwnerHold({ now: () => T0 });
    hold.noteRawInput(EM, '\x1b[A'); // ArrowUp: a raw byte that opened a draft nobody typed into
    assert.equal(hold.draftOpen(EM), true, 'the arrow key opened a draft');
    const { router, calls, reads } = draftRouter({ w, clock, hold, composer: '' });
    const id = pushRow(w);

    const held = await router.drainOnce({ owner: 'drain-b' });
    assert.equal(held.pending, 1);
    assert.equal(held.delivered, 0);
    assert.equal(calls.length, 0, 'the row was held, never submitted');
    assert.equal(eventRows(w.db)[0].last_error, 'user_driving');
    assert.deepEqual(reads, [EM], 'the first drain asked for exactly one screen check of the target');
    await new Promise((resolve) => setImmediate(resolve)); // the read resolves -> clearDraft
    assert.equal(hold.draftOpen(EM), false, 'the composer is empty, so the draft is cleared');

    clock.advance(120_000);
    const next = await router.drainOnce({ owner: 'drain-b' });
    assert.equal(next.delivered, 1, 'the next drain delivers the row');
    assert.equal(calls.length, 1);
    assert.equal(eventRows(w.db, 'WHERE id = ?', [id])[0].state, 'delivered');
  });

  test('a TEXT composer keeps the draft and the row stays pending (fail closed)', async () => {
    const w = world();
    const clock = fakeClock();
    const hold = createOwnerHold({ now: () => T0 });
    hold.noteRawInput(EM, 'let me finish this th');
    const { router, calls, reads } = draftRouter({ w, clock, hold, composer: 'progress check' });
    const id = pushRow(w);

    const held = await router.drainOnce({ owner: 'drain-b' });
    assert.equal(held.pending, 1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(hold.draftOpen(EM), true, 'the composer shows text — the draft stands');
    assert.equal(calls.length, 0);

    clock.advance(120_000);
    const again = await router.drainOnce({ owner: 'drain-b' });
    assert.equal(again.pending, 1);
    assert.equal(again.delivered, 0);
    assert.equal(eventRows(w.db, 'WHERE id = ?', [id])[0].last_error, 'user_driving');
    assert.equal(calls.length, 0, 'never typed over the owner\'s unsent prompt');
    assert.equal(reads.length, 2, 'a fresh drain past the 30 s window asks again');
  });

  test('createComposerScreenCheck threads 14.js\'s readers in as opts and fails closed without them', async () => {
    const cleared = [];
    const hold = { clearDraft: (id) => { cleared.push(id); return true; } };
    // Two sessions: one carrying `_providerId`, one whose id must come from the threaded
    // `providerIdFromCmd(session.cmd)` — the exact fallback server/parts/30-wait-state.js uses, and the
    // one `_providerIdFromCmd('claude …')` answers 'claude-code' for.
    const sessions = {
      [EM]: { cmd: 'claude --resume', _providerId: 'claude-code' },
      'sess-fallback': { cmd: '/usr/local/bin/claude --resume' },
    };
    const S = {
      getSession: (id) => sessions[id] || null,
      _statusBindings: {
        readWaitViewport: async () => ({ read: 'ok', text: '❯\n────────────────' }),
        currentWaitViewport: (_session, obs) => obs,
      },
    };
    const readers = { readViewportText: () => 'x', providerIdFromCmd: () => 'claude-code' };
    const check = createComposerScreenCheck(S, hold, readers);
    check(EM);
    check('sess-fallback');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(cleared, [EM, 'sess-fallback'], 'an empty composer clears via both the id and the cmd fallback');

    // Either reader missing -> readComposer resolves null, the draft is NEVER cleared (fail closed).
    const logged = [];
    const realError = console.error;
    console.error = (...args) => { logged.push(args.join(' ')); };
    try {
      const inert = createComposerScreenCheck(S, hold, { providerIdFromCmd: () => 'claude-code' });
      inert(EM);
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      console.error = realError;
    }
    assert.deepEqual(cleared, [EM, 'sess-fallback'], 'a missing viewport reader never clears the draft');
    assert.match(logged.join('\n'), /\[program-events\] draft check unavailable: readViewportText/);
  });
});
