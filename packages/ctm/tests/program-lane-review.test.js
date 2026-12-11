'use strict';

// @test-inputs: ../lib/program/lane-review.js ../lib/program/lane-review-flag.js ../lib/program/lane-evidence-readers.js ../lib/program/lane-evidence.js ../lib/program/watchdog-wiring.js ../lib/migrations/v64-program-store.js ../lib/storage/program-store.js

// The INDEPENDENT REVIEW over `lane.evidence.review`: "the EM reads a
// verdict, not a diff".
//
// TIER: unit, over the REAL store on an in-memory better-sqlite3 handle (no port, no process, nothing
// written in the tree), with the launcher and the clock INJECTED: no test here starts a worker,
// which is the brief's own constraint for this change. The dispatch rides the real tick
// (lib/program/watchdog-wiring.js#createProgressLedgerTick), so the wiring the server uses is the one
// exercised — the step is never called by hand in a way the tick could not call it.
//
// The flag is passed as the tick's own injected `env` (never process.env at module level): the
// reader and the step read the SAME object, which is what "off means one thing" requires.
//
// One review per (lane, ready report), idempotent per report id · the verdict lands in
// lane.evidence.review with verdict ∈ {pass,concerns,fail} + findings + at + worker id · a failed
// worker records 'unknown' and touches nothing else · the mechanical classes dispatch nothing
// without an EM ask · flag off ⇒ no dispatch and no review on the record.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { recordReport } = require('../lib/program/report');
const { createProgressLedgerTick } = require('../lib/program/watchdog-wiring');
const { laneEvidence } = require('../lib/program/lane-evidence');
const { createReadLaneReview, createLaneEvidenceReaders } = require('../lib/program/lane-evidence-readers');
const { getLane, latestReports } = require('../lib/program/store-read');
const review = require('../lib/program/lane-review');
const { laneReviewEnabled } = require('../lib/program/lane-review-flag');
const { ENSURE_ONLY_COLUMNS } = require('../lib/migrations/v64-program-store');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em';
const T0 = Date.parse('2026-11-16T12:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const FLAG_ON = Object.freeze({});
const FLAG_OFF = Object.freeze({ CTM_PROGRAM_LANE_REVIEW: '0' });

// --- fixtures -------------------------------------------------------------------------------------

/** One program, its EM, and one lane per `laneClasses` entry — every row through the real store. */
function world({ laneClasses = ['risky'] } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-review', title: 'prog-review', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}', createdAt: iso(T0),
  }).id;
  const lanes = laneClasses.map((laneClass, index) => {
    const slug = `lane-${index + 1}`;
    const sessionId = `sess-tl-${index + 1}`;
    const ticketId = mutate('programLaneCreate', {
      programId, slug, title: slug, laneClass, whySession: 'multi_wp',
      scopeMd: 'scope', sourceMd: 'source', repoRoot: `/repo/${slug}`, ctmSessionId: sessionId, createdAt: iso(T0),
      doneCriteriaJson: JSON.stringify(['the refusal is 409', 'the reason is recorded verbatim']),
    }).ticket_id;
    mutate('programMemberUpsert', { ctmSessionId: sessionId, programId, role: 'tl', ticketId, joinedAt: iso(T0) });
    return { ticketId, sessionId, slug, laneClass };
  });
  return { db, store, mutate, programId, lanes };
}

/** One report through the real door — the row the review step reads for "is this lane ready?". */
function report(w, lane, { at = T0, state = 'ready', summary = 'all tests pass; landed on main' } = {}) {
  return recordReport(
    { ctmSessionId: lane.sessionId, state, summary, waiting_on: null, question: null },
    { db: w.db, mutate: w.mutate, now: () => new Date(at) },
  );
}

/** A recording launcher — the ONLY thing a test can call a "worker launch" here (no process starts). */
function launcher({ fail = false } = {}) {
  const started = [];
  return {
    started,
    launch: async (input) => {
      if (fail) return null;
      const id = `w-${started.length + 1}`;
      started.push({ ...input, workerId: id });
      return { ctm_session_id: id };
    },
  };
}

/** The tick with the review step riding it, exactly as lib/program/watchdog-wiring.js builds it. */
function tickFor(w, { clock, env = FLAG_ON, launched = launcher(), status = null, requested = null } = {}) {
  return createProgressLedgerTick({
    db: () => w.db, router: null, now: () => clock.t, env,
    readLandingJob: null, silenceReaders: null,
    store: w.mutate,
    launchReview: launched.launch,
    readWorkerStatus: status ? status.reader : null,
    reviewRequested: requested || null,
  });
}

const laneRow = (w, ticketId) => w.db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(ticketId);
const eventCount = (w) => w.db.prepare('SELECT COUNT(*) AS n FROM program_events').get().n;
const recordFor = (w, ticketId) => JSON.parse(laneRow(w, ticketId).review_json || 'null');

/** The derived evidence record as the EM's board reads it — the real reader over the real lane row. */
function evidenceFor(w, ticketId, env = FLAG_ON) {
  return laneEvidence(
    getLane(w.db, ticketId),
    latestReports(w.db, ticketId, 5),
    { readReview: createReadLaneReview({ db: () => w.db, env }) },
  );
}

// --- One review per (lane, ready report) ---------------------------------------------------

test('a ready on a risky lane dispatches exactly one review worker; the same report id never dispatches twice', async () => {
  const w = world({ laneClasses: ['risky'] });
  const lane = w.lanes[0];
  await report(w, lane);
  const clock = { t: T0 + 60_000 };
  const launched = launcher();
  const tick = tickFor(w, { clock, launched });

  const first = await tick.tickOnce();
  assert.equal(tick.reviewSummary().dispatched, 1, 'the first pass dispatches exactly one');
  assert.equal(launched.started.length, 1, 'and exactly one worker was asked to start');

  // Three more passes over the SAME ready report: the record already names that report id ⇒ nothing.
  await tick.tickOnce();
  await tick.tickOnce();
  const fourth = await tick.tickOnce();
  assert.equal(launched.started.length, 1, 'a repeat over the same report dispatches none');
  assert.equal(tick.reviewSummary().dispatched, 0);
  assert.equal(recordFor(w, lane.ticketId).report_id, String(latestReports(w.db, lane.ticketId, 1)[0].id));
});

test('(the bound): a SECOND ready after a correction is a new report id and gets its own single review', async () => {
  const w = world({ laneClasses: ['risky'] });
  const lane = w.lanes[0];
  await report(w, lane);
  const clock = { t: T0 };
  const launched = launcher();
  const tick = tickFor(w, { clock, launched });
  await tick.tickOnce();
  assert.equal(launched.started.length, 1);

  clock.t = T0 + 120_000;
  await report(w, lane, { at: T0 + 120_000, summary: 'corrected: the reason is recorded verbatim now' });
  await tick.tickOnce();
  assert.equal(launched.started.length, 2, 'one review per READY, not per lane');
  assert.equal(recordFor(w, lane.ticketId).report_id, String(latestReports(w.db, lane.ticketId, 1)[0].id), 'the record follows the newest ready');
});

// --- The verdict lands in lane.evidence.review ---------------------------------------------

test('the verdict lands in lane.evidence.review — verdict, findings[], at and the worker session id', async () => {
  const w = world({ laneClasses: ['risky'] });
  const lane = w.lanes[0];
  await report(w, lane);
  const clock = { t: T0 + 60_000 };
  const launched = launcher();
  const terminal = {
    reader: async () => ({ status: 'report_ready', report_text: 'verdict noted\n\nVERDICT: concerns\nFINDINGS:\n- lib/x.js:3 — the criterion is not met\n- lib/y.js:9 — no test names this branch\n' }),
  };
  const tick = tickFor(w, { clock, launched, status: terminal });

  await tick.tickOnce();
  const open = recordFor(w, lane.ticketId);
  assert.equal(open.verdict, 'unknown', 'the dispatch records "no verdict yet" — never a guessed one');
  assert.equal(open.worker_ctm_session_id, 'w-1', 'the worker that will answer is named');
  assert.equal(open.report_id, String(latestReports(w.db, lane.ticketId, 1)[0].id));

  clock.t = T0 + 180_000;
  const settled = await tick.tickOnce();
  assert.equal(tick.reviewSummary().settled, 1, 'the terminal worker settles the record');
  const stored = recordFor(w, lane.ticketId);
  assert.equal(stored.verdict, 'concerns');
  assert.deepEqual(stored.findings, ['lib/x.js:3 — the criterion is not met', 'lib/y.js:9 — no test names this branch']);
  assert.equal(stored.at, iso(T0 + 180_000));
  assert.equal(stored.worker_ctm_session_id, 'w-1');

  // The reader the board uses, over the real lane row: the record the store holds is the record the EM
  // reads — `review.verdict` is one of the three the shape allows.
  const evidence = evidenceFor(w, lane.ticketId);
  assert.equal(evidence.review.verdict, 'concerns');
  assert.deepEqual(evidence.review.findings, stored.findings);
  assert.equal(evidence.review.worker_ctm_session_id, 'w-1');
  assert.ok(['pass', 'concerns', 'fail'].includes(evidence.review.verdict));

  // And a settled review is never re-dispatched for its own report id.
  await tick.tickOnce();
  assert.equal(launched.started.length, 1);
});

test('(the reader): a review_json the parser cannot read is "no verdict yet", never a thrown board', () => {
  const w = world({ laneClasses: ['risky'] });
  const lane = w.lanes[0];
  w.mutate('programLaneUpdate', { ticketId: lane.ticketId, reviewJson: '{not json', updatedAt: iso(T0) });
  assert.equal(evidenceFor(w, lane.ticketId).review, null);
  w.mutate('programLaneUpdate', { ticketId: lane.ticketId, reviewJson: JSON.stringify({ verdict: 'pass', findings: [] }), updatedAt: iso(T0) });
  const record = evidenceFor(w, lane.ticketId).review;
  assert.equal(record.verdict, 'pass');
  assert.deepEqual(record.findings, []);
});

// --- A failure is 'unknown' and non-blocking -----------------------------------------------

test('a worker that fails (or times out) records verdict unknown and changes nothing else', async () => {
  const w = world({ laneClasses: ['risky'] });
  const lane = w.lanes[0];
  await report(w, lane);
  const clock = { t: T0 + 60_000 };
  const launched = launcher();
  const before = {
    events: eventCount(w),
    row: laneRow(w, lane.ticketId),
    report: latestReports(w.db, lane.ticketId, 1)[0],
  };
  const tick = tickFor(w, { clock, launched, status: { reader: async () => ({ status: 'failed', report_text: '' }) } });

  await tick.tickOnce();
  clock.t = T0 + 300_000;
  await tick.tickOnce();

  const stored = recordFor(w, lane.ticketId);
  assert.equal(stored.verdict, 'unknown', 'a failed worker has no verdict — it is stated, not invented');
  assert.equal(stored.worker_ctm_session_id, 'w-1');
  // The anti-goal, asserted rather than promised: the review never touches the landing queue, the
  // lane's job, its stage, its ending or its reports — and it writes no event row of its own.
  const after = laneRow(w, lane.ticketId);
  assert.equal(eventCount(w), before.events, 'no program_events row is written for a review');
  for (const column of ['ended_json', 'waiting_on_json', 'stall_count', 'model_choice_json', 'ctm_session_id']) {
    assert.equal(after[column], before.row[column], `program_lanes.${column} is untouched`);
  }
  // The ONE column the review writes is its own: `updated_at` moves to the review's `at` and nothing
  // else in the row moved — the review record is the only write this change makes to a lane.
  assert.equal(after.updated_at, stored.at);
  assert.deepEqual(latestReports(w.db, lane.ticketId, 1)[0], before.report, 'the lane\'s own report row is byte-identical');
});

test('a launcher that refuses records NOTHING (an id-less review would be unreadable), and the next pass retries', async () => {
  const w = world({ laneClasses: ['risky'] });
  const lane = w.lanes[0];
  await report(w, lane);
  const clock = { t: T0 };
  const refusing = launcher({ fail: true });
  const tick = tickFor(w, { clock, launched: refusing });
  await tick.tickOnce();
  assert.equal(tick.reviewSummary().dispatched, 0);
  assert.equal(laneRow(w, lane.ticketId).review_json, null);
  assert.equal(evidenceFor(w, lane.ticketId).review, null, 'no review ⇒ the record says so');
});

// --- The mechanical classes ----------------------------------------------------------------

test('an implementation / mechanical / fanout lane with no EM request dispatches nothing', async () => {
  const w = world({ laneClasses: ['implementation', 'mechanical', 'fanout', 'owner_facing'] });
  for (const lane of w.lanes) await report(w, lane);
  const clock = { t: T0 };
  const launched = launcher();
  const tick = tickFor(w, { clock, launched });
  await tick.tickOnce();
  assert.equal(tick.reviewSummary().dispatched, 0, 'no class outside risky|design is worth 8–12 reflection calls');
  assert.equal(launched.started.length, 0);
  for (const lane of w.lanes) assert.equal(laneRow(w, lane.ticketId).review_json, null);
});

test('(the design class is in): a ready on a DESIGN lane dispatches one', async () => {
  const w = world({ laneClasses: ['design'] });
  const lane = w.lanes[0];
  await report(w, lane);
  const launched = launcher();
  const tick = tickFor(w, { clock: { t: T0 }, launched });
  await tick.tickOnce();
  assert.equal(tick.reviewSummary().dispatched, 1);
  assert.equal(recordFor(w, lane.ticketId).report_id, String(latestReports(w.db, lane.ticketId, 1)[0].id));
});

test('(EM request): an explicit ask dispatches on a class the gate refuses — once per report, whatever its state', async () => {
  const w = world({ laneClasses: ['implementation'] });
  const lane = w.lanes[0];
  await report(w, lane, { state: 'progress', summary: 'still working' });
  const launched = launcher();
  // Names no EM-request FIELD, so the smallest version is an injectable ask (never a new column and
  // never a new door): the EM's own ask replaces the class clause, and the report-id bound still holds.
  const requested = () => true;
  const askTick = tickFor(w, { clock: { t: T0 }, launched, requested });
  await askTick.tickOnce();
  assert.equal(askTick.reviewSummary().dispatched, 1, 'the EM can ask for a review of any lane class');
  await askTick.tickOnce();
  assert.equal(askTick.reviewSummary().dispatched, 0, 'the ask is still bounded to one review per report');

  await report(w, lane, { at: T0 + 60_000 });
  await askTick.tickOnce();
  assert.equal(askTick.reviewSummary().dispatched, 1, 'a new report gets its own single review');
  assert.equal(launched.started.length, 2);
});

// --- The flag ------------------------------------------------------------------------------

test('flag off ⇒ no dispatch, no worker launch, and no review on the evidence record', async () => {
  const w = world({ laneClasses: ['risky'] });
  const lane = w.lanes[0];
  await report(w, lane);
  const launched = launcher();
  const off = tickFor(w, { clock: { t: T0 }, env: FLAG_OFF, launched });
  await off.tickOnce();
  assert.deepEqual(off.reviewSummary(), { dispatched: 0, settled: 0 });
  assert.equal(launched.started.length, 0);
  assert.equal(laneRow(w, lane.ticketId).review_json, null, 'nothing is written at all');
  assert.equal(evidenceFor(w, lane.ticketId, FLAG_OFF).review, null, 'and the record carries no review');
});

test('the two flags are independent — the ledger switch does not switch the review off', async () => {
  const w = world({ laneClasses: ['risky'] });
  const lane = w.lanes[0];
  await report(w, lane);
  const launched = launcher();
  const ledgerOff = tickFor(w, { clock: { t: T0 }, env: { CTM_PROGRAM_LEDGER: '0' }, launched });
  await ledgerOff.tickOnce();
  assert.equal(ledgerOff.reviewSummary().dispatched, 1, 'CTM_PROGRAM_LEDGER=0 silences the ledger, not the review');
  assert.equal(recordFor(w, lane.ticketId).worker_ctm_session_id, 'w-1');
});

// --- the pure half: the rule, the brief, the parser -----------------------------------------------

test('the decision is one pure rule: flag, report, class, then "already reviewed for THIS report id"', () => {
  const ready = { id: 7, state: 'ready' };
  const base = { laneClass: 'risky', report: ready, review: null, requested: false, enabled: true };
  assert.equal(review.reviewDecision(base).needed, true);
  assert.equal(review.reviewDecision({ ...base, enabled: false }).reason, 'flag_off');
  assert.equal(review.reviewDecision({ ...base, report: null }).reason, 'no_report');
  assert.equal(review.reviewDecision({ ...base, report: { state: 'ready' } }).reason, 'no_report_id');
  assert.equal(review.reviewDecision({ ...base, report: { id: 7, state: 'progress' } }).reason, 'not_ready');
  assert.equal(review.reviewDecision({ ...base, laneClass: 'implementation' }).reason, 'lane_class');
  assert.equal(review.reviewDecision({ ...base, review: { verdict: 'pass', report_id: '7' } }).reason, 'already_reviewed');
  assert.equal(review.reviewDecision({ ...base, review: { verdict: 'pass', report_id: '6' } }).needed, true, 'a review of an OLDER ready does not answer for this one');
  assert.equal(review.reviewDecision({ ...base, requested: true, laneClass: 'implementation' }).needed, true, 'the EM can ask for any class');
  assert.deepEqual(Object.keys(review.reviewDecision(base)).sort(), ['lane_class', 'needed', 'reason', 'report_id']);
});

test('the generated brief carries the four things the rule names — and never a "## Files owned" section', () => {
  const text = review.reviewBriefFor({
    lane: { ticketId: 'lane_1', slug: 'lane-one', laneClass: 'risky', repoRoot: '/repo/lane-one' },
    report: { state: 'ready', summary: 'all tests pass; landed on main' },
    criteria: ['the refusal is 409', 'the reason is recorded verbatim'],
  });
  assert.match(text, /^# Independent review — lane lane-one/m);
  assert.match(text, /- branch\/worktree: \/repo\/lane-one/);
  assert.match(text, /C1: the refusal is 409/);
  assert.match(text, /all tests pass; landed on main/);
  assert.match(text, /verdict — pass, concerns or fail\?/);
  assert.match(text, /VERDICT: pass\|concerns\|fail/);
  // A review worker owns no files; the brief must not hand it a scope section
  // (lib/session-create/delegate-worker/parts/01-read-worker.js refuses `review_brief_owns_files`).
  assert.ok(!/##\s*Files owned/i.test(text), 'a review brief must not own files');
  // A lane with no criteria records none — and still gets a brief.
  assert.match(review.reviewBriefFor({ lane: {}, report: null, criteria: [] }), /\(none were recorded at create/);
});

test('the verdict parser answers the worker\'s own words, and never invents one', () => {
  assert.deepEqual(review.parseReviewVerdict('VERDICT: pass\nFINDINGS:\n- lib/a.js:1 — holds'), { verdict: 'pass', findings: ['lib/a.js:1 — holds'] });
  assert.equal(review.parseReviewVerdict('verdict: FAIL\nfindings:').verdict, 'fail');
  assert.equal(review.parseReviewVerdict('I had a look around and it seems fine.'), null, 'prose without a verdict is not a verdict');
  assert.equal(review.parseReviewVerdict(''), null);
  assert.equal(review.parseReviewVerdict(null), null);
  assert.deepEqual(review.parseReviewVerdict('VERDICT: concerns\nFINDINGS:\n\n- one\n# Notes\n- not a finding').findings, ['one']);
});

test('parseReviewRecord is the one normalizer: a record without a verdict is no record', () => {
  assert.equal(review.parseReviewRecord(''), null);
  assert.equal(review.parseReviewRecord(null), null);
  assert.equal(review.parseReviewRecord('[]'), null);
  assert.equal(review.parseReviewRecord(JSON.stringify({ findings: [] })), null);
  const parsed = review.parseReviewRecord(JSON.stringify({ verdict: 'pass', findings: ['ok', 7, null], at: 'x', worker_ctm_session_id: 'w' }));
  assert.deepEqual(parsed.findings, ['ok', '7'], 'a non-string finding is read as its text, never dropped silently');
  assert.equal(parsed.report_id, null);
  assert.equal(review.isOpenReview({ verdict: 'unknown', worker_ctm_session_id: 'w' }), true);
  assert.equal(review.isOpenReview({ verdict: 'pass', worker_ctm_session_id: 'w' }), false);
  assert.equal(review.isOpenReview({ verdict: 'unknown', worker_ctm_session_id: null }), false);
});

// --- the launch path this change supplies ----------------------------------------------------------

test('the launcher writes the brief inside the worktree and starts a REVIEW-profile worker with the program EM as parent', async () => {
  const writes = [];
  const calls = [];
  const launch = review.createReviewLauncher({
    mkdir: async (dir) => { writes.push({ dir }); },
    writeFile: async (file, text) => { writes.push({ file, text }); },
    delegateWorker: () => ({ createWorkerSession: async (opts) => { calls.push(opts); return { ctm_session_id: 'w-9' }; } }),
  });
  const started = await launch({
    program: { id: 'prog', em_ctm_session_id: EM },
    lane: { ticketId: 'lane_1', slug: 'lane-one', repoRoot: '/repo/lane-one' },
    report: { id: 12, state: 'ready' },
    briefText: '# brief\n',
  });
  assert.deepEqual(started, { ctm_session_id: 'w-9' });
  assert.equal(writes.length, 2, 'one mkdir, one brief');
  const briefDir = path.join('/repo/lane-one', '.lane', 'briefs');
  assert.equal(writes[0].dir, briefDir, 'the brief directory is created INSIDE the worktree, never beside the data dir');
  assert.equal(writes[1].file, path.join(briefDir, 'lane-review-lane_1-12.md'),
    'the brief is written inside the lane worktree — createWorkerSession refuses a brief outside cwd (brief_path_outside_cwd)');
  assert.equal(calls[0].workerProfile, 'review', 'a read-only worker profile — no new profile, no new permission');
  assert.equal(calls[0].parentAgentSessionId, EM, 'the program EM owns it, so the EM can read it back');
  assert.equal(calls[0].cwd, '/repo/lane-one');
  assert.equal(calls[0].route, undefined, 'the stored delegate pick, never a new vendor');
  assert.equal(calls[0].model, undefined);
  assert.ok(!/##\s*Files owned/i.test(writes[1].text));
  // No EM to own it, or no worktree to read: nothing is written and nothing is started.
  assert.equal(await launch({ program: {}, lane: { repoRoot: '/x' }, report: { id: 1 }, briefText: 'b' }), null);
  assert.equal(await launch({ program: { em_ctm_session_id: EM }, lane: {}, report: { id: 1 }, briefText: 'b' }), null);
  assert.equal(writes.length, 2, 'a refused launch writes no brief at all');
});

// --- The final review's `routing_job` ---------------------------------

test('the lane marker\'s own cell rides the launch as routing_job {role, job, condition}', async () => {
  const calls = [];
  const launch = review.createReviewLauncher({
    mkdir: async () => {},
    writeFile: async () => {},
    // The marker module's OWN reader shape: `{cell}` from the worktree's git dir (injected here so the
    // test drives no filesystem). 'bugfix/recipe/ordinary' is a real cell of the closed vocabulary.
    readLaneMarker: async (cwd) => { assert.equal(cwd, '/repo/lane-one'); return { cell: 'bugfix/recipe/ordinary' }; },
    reviewCondition: () => 'tools=probe',
    delegateWorker: () => ({ createWorkerSession: async (opts) => { calls.push(opts); return { ctm_session_id: 'w-9' }; } }),
  });
  const started = await launch({
    program: { id: 'prog', em_ctm_session_id: EM },
    lane: { ticketId: 'lane_1', slug: 'lane-one', repoRoot: '/repo/lane-one' },
    report: { id: 12, state: 'ready' },
    briefText: '# brief\n',
  });
  assert.deepEqual(started, { ctm_session_id: 'w-9' });
  assert.deepEqual(calls[0].routing_job, { role: 'reviewer', job: 'bugfix/recipe/ordinary', condition: 'tools=probe' });
  // The job is the ONLY thing the marker adds — the launch is otherwise byte-for-byte today's.
  assert.equal(calls[0].route, undefined);
  assert.equal(calls[0].model, undefined);
  assert.equal(calls[0].workerProfile, 'review');
});

test('no marker / a cell outside the vocabulary passes NO routing_job at all', async () => {
  const cases = [
    { name: 'no marker', marker: null },
    { name: 'an empty cell', marker: { cell: '' } },
    { name: 'a two-part cell', marker: { cell: 'bugfix/recipe' } },
    { name: 'four parts', marker: { cell: 'bugfix/recipe/ordinary/extra' } },
    // The vocabulary, not the regex, is the judge: 'notacell' is three parts but names no work type.
    { name: 'a bad work type', marker: { cell: 'nope/recipe/ordinary' } },
    { name: 'a bad nature', marker: { cell: 'bugfix/nope/ordinary' } },
    { name: 'a bad risk', marker: { cell: 'bugfix/recipe/nope' } },
    { name: 'a non-string cell', marker: { cell: 7 } },
  ];
  for (const testCase of cases) {
    const calls = [];
    const launch = review.createReviewLauncher({
      mkdir: async () => {},
      writeFile: async () => {},
      readLaneMarker: async () => testCase.marker,
      reviewCondition: () => 'tools=probe',
      delegateWorker: () => ({ createWorkerSession: async (opts) => { calls.push(opts); return { ctm_session_id: 'w-9' }; } }),
    });
    await launch({
      program: { id: 'prog', em_ctm_session_id: EM },
      lane: { ticketId: 'lane_1', slug: 'lane-one', repoRoot: '/repo/lane-one' },
      report: { id: 12, state: 'ready' },
      briefText: '# brief\n',
    });
    assert.equal('routing_job' in calls[0], false, `${testCase.name}: the launch must name no job`);
  }
});

test('an unreadable marker is REPORTED, and the review still launches with no routing_job', async () => {
  const calls = [];
  const warns = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warns.push(args.join(' ')); };
  try {
    const launch = review.createReviewLauncher({
      mkdir: async () => {},
      writeFile: async () => {},
      readLaneMarker: async () => { throw new Error('no .git here'); },
      reviewCondition: () => 'tools=probe',
      delegateWorker: () => ({ createWorkerSession: async (opts) => { calls.push(opts); return { ctm_session_id: 'w-9' }; } }),
    });
    const started = await launch({
      program: { id: 'prog', em_ctm_session_id: EM },
      lane: { ticketId: 'lane_1', slug: 'lane-one', repoRoot: '/repo/lane-one' },
      report: { id: 12, state: 'ready' },
      briefText: '# brief\n',
    });
    assert.deepEqual(started, { ctm_session_id: 'w-9' }, 'an unreadable marker never blocks the review');
    assert.equal('routing_job' in calls[0], false);
    assert.equal(warns.length, 1, 'the failure is reported, not swallowed');
    assert.match(warns[0], /no \.git here/);
  } finally { console.warn = originalWarn; }
});

test('containment: the brief is written INSIDE the lane worktree cwd, so createWorkerSession accepts the launch', async () => {
  // The regression this pins: `createWorkerSession` refuses a brief that does not resolve inside the cwd
  // it is handed (lib/session-create/worker-brief.js#validateBriefRealpathInsideCwd →
  // WorkerBriefError 'brief_path_outside_cwd'), so a brief written under the CTM data dir — outside the
  // lane's worktree — was never launched, and review_json stayed null on every lane.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-review-'));
  const cwd = path.join(root, 'lane-one');
  fs.mkdirSync(cwd, { recursive: true });
  const dataDir = path.join(root, 'ctm-data'); // deliberately OUTSIDE the lane's worktree
  const calls = [];
  const launch = review.createReviewLauncher({
    dataDir: () => dataDir,
    delegateWorker: () => ({ createWorkerSession: async (opts) => { calls.push(opts); return { ctm_session_id: 'w-7' }; } }),
  });
  try {
    const started = await launch({
      program: { id: 'prog', em_ctm_session_id: EM },
      lane: { ticketId: 'lane_1', slug: 'lane-one', repoRoot: cwd },
      report: { id: 12, state: 'ready' },
      briefText: '# brief\n',
    });
    assert.deepEqual(started, { ctm_session_id: 'w-7' }, 'an accepted launch still answers the worker id');
    const { briefPath } = calls[0];
    assert.equal(calls[0].cwd, cwd);
    // The containment rule the launch guard enforces: briefPath resolves inside the worker's cwd.
    const rel = path.relative(cwd, briefPath);
    assert.ok(rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel),
      `briefPath ${briefPath} must resolve inside cwd ${cwd} (relative=${rel})`);
    // ...and the brief text really landed where the worker will read it.
    assert.equal(fs.readFileSync(briefPath, 'utf8'), '# brief\n');
    assert.equal(fs.statSync(briefPath).mode & 0o777, 0o600, 'the brief keeps its 0600 mode');
    assert.equal(calls[0].workerProfile, 'review');
    assert.equal(calls[0].route, undefined);
    assert.equal(calls[0].model, undefined);

    // A traversal in the ticket/report id cannot escape the cwd either.
    const escaping = await launch({
      program: { id: 'prog', em_ctm_session_id: EM },
      lane: { ticketId: '../../etc/passwd', slug: 'lane-one', repoRoot: cwd },
      report: { id: 13, state: 'ready' },
      briefText: 'b\n',
    });
    assert.deepEqual(escaping, { ctm_session_id: 'w-7' });
    const escapedRel = path.relative(cwd, calls[1].briefPath);
    assert.ok(escapedRel && !escapedRel.startsWith(`..${path.sep}`) && !path.isAbsolute(escapedRel),
      `a traversal ticket id must not escape cwd (got ${escapedRel})`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the flag module reads the switch through the shared parser, and defaults ON in source', () => {
  assert.equal(laneReviewEnabled({}), true);
  assert.equal(laneReviewEnabled({ CTM_PROGRAM_LANE_REVIEW: '0' }), false);
  assert.equal(laneReviewEnabled({ CTM_PROGRAM_LANE_REVIEW: 'false' }), false);
  assert.equal(laneReviewEnabled({ CTM_PROGRAM_LANE_REVIEW: '1' }), true);
  assert.equal(review.UNKNOWN_VERDICT, 'unknown');
  assert.deepEqual([...review.LANE_REVIEW_CLASSES], ['risky', 'design']);
  assert.deepEqual([...review.REVIEW_VERDICTS], ['pass', 'concerns', 'fail']);
});

// --- the schema and the reader bag -----------------------------------------------------------------

test('(schema): review_json is an ensure-only program_lanes column, and the reader bag carries readReview', () => {
  assert.ok(ENSURE_ONLY_COLUMNS.some(([table, column, type]) => table === 'program_lanes' && column === 'review_json' && type === 'TEXT'));
  const readers = createLaneEvidenceReaders();
  assert.equal(typeof readers.readReview, 'function');
  assert.equal(typeof readers.readLandingJob, 'function');
  assert.equal(typeof readers.readRunnerAlive, 'function');
  // A caller that wired no db has no review to read — and never throws on the EM's board.
  assert.equal(readers.readReview({ ticketId: 'lane_1' }, []), null);
  assert.equal(readers.readReview(null, []), null);
});

// --- A verdict is never settled from an interim report ---------------------------------

// The REAL status producer over a REAL live reviewer session whose report skeleton is already on
// disk — the exact shape that settled a verdict from a half-written file. Only the deps are
// fakes (a temp data dir, a session map, a worker row); getWorkerStatus and the report-file probe
// are production code.
function liveReviewerStatus() {
  const delegateWorker = require('../lib/session-create/delegate-worker');
  const state = require('../lib/session-create/delegate-worker/state');
  const { WorkerStreamObserver } = require('../lib/worker-turn-counter');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-review-live-'));
  try {
    const id = 'e1e1e1e1-1111-4111-8111-e1e1e1e1e1e1';
    const reportsDir = path.join(dir, 'worker-reports');
    fs.mkdirSync(reportsDir, { recursive: true });
    fs.writeFileSync(path.join(reportsDir, `${id}.md`), 'skeleton only\n\nVERDICT: pass\n');
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    observer.feed(`${JSON.stringify({ type: 'assistant', message: { id: 'm1' } })}\n`);
    const session = { id, agentRole: 'worker', _exitCode: null, ptyProcess: {}, _workerTurnCounter: observer };
    delegateWorker.configure({
      getDataDir: () => dir,
      getSession: (sessId) => (sessId === id ? session : null),
      dbModule: {
        getAgentSessionByCtmId: () => ({ agent_role: 'worker' }),
        getWorkerSession: () => ({ ctm_session_id: id, generation: 1, terminal_at: '', terminal_status: '', launch_json: '{}', runtime_json: '{}' }),
      },
    });
    const payload = delegateWorker.getWorkerStatus(id);
    return { payload, terminal: state.WORKER_TERMINAL_STATUSES };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a live provisional reviewer settles nothing — its producer status is non-terminal', async () => {
  const { payload, terminal } = liveReviewerStatus();
  const w = world({ laneClasses: ['risky'] });
  const lane = w.lanes[0];
  await report(w, lane);
  const clock = { t: T0 + 60_000 };
  const launched = launcher();
  const tick = tickFor(w, { clock, launched, status: { reader: async () => payload } });

  await tick.tickOnce(); // dispatch: the record opens with "no verdict yet"
  assert.equal(recordFor(w, lane.ticketId).verdict, 'unknown');

  clock.t = T0 + 180_000;
  await tick.tickOnce(); // the settle pass over the still-live reviewer
  assert.equal(tick.reviewSummary().settled, 0, 'a live provisional reviewer settles no review');
  assert.equal(recordFor(w, lane.ticketId).verdict, 'unknown', 'the review stays open, never settled from the skeleton');

  // …and the reason is the producer's own word: a live reviewer is NOT terminal, so
  // TERMINAL_WORKER_STATUSES.includes(status) is false and the settle gate never opens.
  assert.equal(payload.status, 'working', 'the real producer reads a live reviewer as working');
  assert.equal(payload.report_present, true, 'the skeleton file IS present — it is just not the verdict');
  assert.equal(payload.report_provisional, true);
  assert.equal(terminal.has(payload.status), false, 'TERMINAL_WORKER_STATUSES.includes(status) is false for a live reviewer');
});

// ===================================================================================================
// The final-policy CONSUMER sites accept 'final2'. `lane-evidence`'s
// board line publishes `review_policy:'final2'` with per-slot verdicts; `program/report.js`'s ready
// hook auto-opens the final review on a 'final2' lane exactly as it does on a 'final' one.
// ===================================================================================================

const { finalReviewLine } = require('../lib/program/lane-evidence');
const { requestFinalReviewOnReadyReport, configureFinalReviewDoor } = require('../lib/program/report');

test('finalReviewLine publishes review_policy:"final2" with per-slot verdicts', () => {
  const rows = [
    { id: 'r1', round: 1, head: 'h', verdict: 'approve', reviewerSlot: 1, escalatedTrigger: null },
    { id: 'r2', round: 2, head: 'h', verdict: 'request_changes', reviewerSlot: 2, escalatedTrigger: null },
  ];
  const line = finalReviewLine(rows, 'final2');

  assert.equal(line.review_policy, 'final2');
  assert.equal(line.final_review.policy, 'final2');
  assert.deepEqual(line.final_review.slots, [{ slot: 1, verdict: 'approve' }, { slot: 2, verdict: 'request_changes' }]);
});

test('a final2 lane with only one settled slot reports a null verdict for the other slot', () => {
  const line = finalReviewLine([{ id: 'r1', round: 1, verdict: 'approve', reviewerSlot: 1 }], 'final2');

  assert.equal(line.review_policy, 'final2');
  assert.deepEqual(line.final_review.slots, [{ slot: 1, verdict: 'approve' }, { slot: 2, verdict: null }]);
});

test('a "final" lane keeps its byte-for-byte final_review (no slots key)', () => {
  const line = finalReviewLine([{ id: 'r1', round: 1, verdict: 'approve' }], 'final');

  assert.deepEqual(line.final_review, { policy: 'final', rounds: 1, last_verdict: 'approve', escalated_trigger: null });
  assert.equal(Object.prototype.hasOwnProperty.call(line.final_review, 'slots'), false);
});

test('a `ready` report on a final2 lane asks CTM to open its final review', async () => {
  const calls = [];
  configureFinalReviewDoor(() => ({
    requestFinalReview: async (input, deps) => { calls.push({ input, deps }); return { ok: true, review_id: 'frv_f2' }; },
    deps: { f2: true },
  }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-f2-marker-'));
  const gitDir = path.join(dir, '.git');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'ctm-program-lane.json'), JSON.stringify({ reviewPolicy: 'final2' }));
  try {
    const lane = { ticketId: 'lane_f2', placement: { workspace: { path: dir } } };
    const result = await requestFinalReviewOnReadyReport({ db: {} }, lane, 'ready', 'sess-f2');

    assert.deepEqual(result, { ok: true, review_id: 'frv_f2' });
    assert.equal(calls.length, 1, 'the final2 lane auto-opens its review');
    assert.equal(calls[0].deps.f2, true);
  } finally {
    configureFinalReviewDoor(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
