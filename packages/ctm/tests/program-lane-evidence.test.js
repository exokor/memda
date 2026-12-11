'use strict';

// @test-inputs: ../lib/program/lane-evidence.js ../lib/program/lane-evidence-flag.js ../lib/program/report.js ../lib/program/board.js ../lib/program/delivery-class.js ../lib/program/watchdog-lane-steps.js ../lib/program/watchdog.js ../lib/storage/program-store.js ../lib/program/store-read.js

// The LANE
// EVIDENCE RECORD — the dual-control half of the rule, "A lane's 'done/landed/tests pass' is never accepted on
// the TL's word."
//
// The six acceptance criteria plus the meta-test (a `ready` whose prose says
// "all tests pass; landed on main" with nothing checkable behind it) each get their
// own test below, and one more for the ready auto-close clause (the close must
// never end an unverified lane). Everything is driven over an IN-MEMORY better-sqlite3 handle through the
// real store, so this file spawns no process, binds no port and writes nothing in the tree; the
// flag is set inside a test body and restored in `finally`, never at module level.
//
// ONE STAND-IN, NAMED HERE BECAUSE IT IS THE WHOLE POINT: `program_reports.unverified_ready` is an
// ENSURE-ONLY column, and the file that owns the ALTER (lib/migrations/**) is outside this file's set.
// `world({ withColumn: true })` therefore adds it the same way that migration would (a guarded ALTER on
// this test's own throwaway handle) — so the store's write path and the flag-off "byte-identical row"
// check are both exercised for real. See the report that ships with this test.

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { getLane, latestReports } = require('../lib/program/store-read');
const { recordReport } = require('../lib/program/report');
const { buildBoard, buildBoardForEm } = require('../lib/program/board');
const { laneEvidence, laneEvidenceGap } = require('../lib/program/lane-evidence');
const { laneEvidenceEnabled } = require('../lib/program/lane-evidence-flag');
const { verdictFor, rideClaim } = require('../lib/program/delivery-class');
const { createLaneCloseSteps } = require('../lib/program/watchdog-lane-steps');
const { ProgramError } = require('../lib/program/staffing');
const catalog = require('../lib/remote-machine-catalog');

const AT = '2026-11-16T21:00:00.000Z';
const EM = 'sess-em';
const TL = 'sess-tl';
const SHA = 'ca3ad991f56ba65ff9f03b02f7a354e8bca5fae2';
const PUSH = { remote_url: 'https://example.test/repo.git', ref: 'refs/heads/lane-one', sha: SHA };

const OPEN_DBS = [];
after(() => {
  for (const db of OPEN_DBS) db.close();
  catalog._resetForTests();
});

/**
 * The flag is set for ONE body and restored, never at module level. AWAITED (`await fn()`),
 * not `return fn()`: an async body would otherwise resume after its first `await` with the value
 * already restored — the flag would be ON for every read past the first one.
 */
async function withFlag(value, fn) {
  const saved = process.env.CTM_PROGRAM_LANE_EVIDENCE;
  process.env.CTM_PROGRAM_LANE_EVIDENCE = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_PROGRAM_LANE_EVIDENCE;
    else process.env.CTM_PROGRAM_LANE_EVIDENCE = saved;
  }
}

/**
 * One program, one lane, one TL membership — the smallest world this test needs. `withColumn` adds the
 * ensure-only `unverified_ready` column exactly as lib/migrations/**'s guarded ALTER would.
 */
function world({ withColumn = true, machineId = '' } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = store.mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: EM, charterJson: '{}', createdAt: AT,
  }).id;
  const ticketId = store.mutate('programLaneCreate', {
    programId, slug: 'lane-one', title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
    ctmSessionId: TL, createdAt: AT,
  }).ticket_id;
  store.mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: AT });
  store.mutate('programMemberUpsert', { ctmSessionId: TL, programId, role: 'tl', ticketId, joinedAt: AT });
  if (machineId) db.prepare('UPDATE program_lanes SET machine_id = ? WHERE ticket_id = ?').run(machineId, ticketId);
  // GUARDED, as the file header says: lib/storage/program-store.js#ensureOnce's own ALTER has already
  // added this column on a store created through this same handle, and an unguarded second ALTER
  // throws `duplicate column name: unverified_ready`. Mirrors tests/program-report.test.js#ensurePushColumn.
  if (withColumn && !db.prepare('PRAGMA table_info(program_reports)').all()
    .some((row) => row.name === 'unverified_ready')) {
    db.exec('ALTER TABLE program_reports ADD COLUMN unverified_ready INTEGER');
  }
  const deps = { db, mutate, now: () => new Date(AT) };
  return { db, store, mutate, deps, programId, ticketId };
}

function reportRows(db) {
  return db.prepare('SELECT * FROM program_reports ORDER BY id ASC').all();
}

function eventRows(db, kind = 'lane.evidence') {
  return db.prepare('SELECT * FROM program_events WHERE kind = ? ORDER BY id ASC').all(kind);
}

// =============================================================================================
// The record is derived, reader-free and never throws
// =============================================================================================

test('laneEvidence with no readers answers the empty record and never throws', () => {
  const lane = { ticketId: 't1', slug: 'lane-one', repoRoot: '', waitingOn: null };
  const reports = [{ state: 'ready', summary: 'all tests pass', landingJobId: null, waitingOn: null, at: AT }];
  const record = laneEvidence(lane, reports, {});
  assert.deepEqual(record.jobs, []);
  assert.equal(record.jobs_source, null);
  assert.equal(record.on_main, null);
  assert.equal(record.tip_sha, null);
  assert.equal(record.branch, null);
  assert.equal(record.unverified_ready, true, 'a ready with nothing checkable is unverified');
  assert.equal(record.stale, true, 'no reader answered anything, and the record says so');
  assert.deepEqual(record.verifier, { state: 'unknown', culprit: null, at: null });
  assert.equal(record.review, null);
  assert.equal(typeof record.read_at, 'string');

  // Never throws, whatever it is handed: no lane, no reports, no deps, a reader that refuses.
  assert.doesNotThrow(() => laneEvidence(null, null, null));
  assert.equal(laneEvidence(null, null, null).unverified_ready, false, 'no latest report is not `ready`');
  const throwing = laneEvidence(lane, reports, {
    readBranchTip: () => { throw new Error('no repository'); },
    readOnMain: () => { throw new Error('git failed'); },
    readVerifier: () => { throw new Error('queue unreadable'); },
    readLandingJob: () => { throw new Error('no queue root'); },
  });
  assert.equal(throwing.unverified_ready, true, 'a refusing reader is "no reading", not a failure');
  assert.equal(throwing.on_main, null);
});

test('a push target, a tip on main or a job each answer the record\'s ONE flag', () => {
  const lane = { ticketId: 't1', slug: 'lane-one', waitingOn: null };
  const ready = (extra = {}) => [{ state: 'ready', landingJobId: null, waitingOn: null, at: AT, ...extra }];

  assert.equal(laneEvidence(lane, ready({ push: PUSH }), {}).unverified_ready, false, 'a declared push target is evidence');
  assert.equal(laneEvidence(lane, ready(), { readOnMain: () => true }).unverified_ready, false, 'a tip on main is evidence');
  assert.equal(laneEvidence(lane, ready(), { readOnMain: () => false }).unverified_ready, true, 'on main FALSE is not `true`');
  assert.equal(laneEvidence(lane, [{ state: 'progress', at: AT }], {}).unverified_ready, false, 'only a `ready` is judged');
});

// =============================================================================================
// The registry — the class of the new fact, and the reason it is not a bare ride kind
// =============================================================================================

test('lane.evidence is push for unverified_ready, ride for verified, and never a bare ride kind', () => {
  assert.equal(verdictFor('lane.evidence', { reason: 'unverified_ready' }), 'push');
  assert.equal(verdictFor('lane.evidence', { reason: 'verified' }), 'ride');
  assert.equal(verdictFor('lane.evidence', {}), 'push', 'no reason falls through to push — nothing is silently demoted');

  // A bare `lane.evidence` RIDE row would render as `kind IN (…, 'lane.evidence')` in RIDE_CLAIM —
  // which would lease the unverified PUSH rows to the ride carrier and lose the wake. The registry
  // therefore keys on the reason alone (lib/program/delivery-class.js).
  const claim = rideClaim();
  assert.equal(claim.always.includes('lane.evidence'), false);
  assert.equal(claim.kinds.includes('lane.evidence'), true);
  assert.deepEqual(claim.reasons.find((entry) => entry.kind === 'lane.evidence').values, ['verified']);
});

// =============================================================================================
// The recorded landing_job_id is the required path; the branch join may answer null
// =============================================================================================

test('the recorded job id is read as `recorded`, and a null branch reader still passes', () => {
  const lane = { ticketId: 't1', slug: 'lane-one', waitingOn: null };
  const reports = [{ state: 'ready', landingJobId: 'job_1', waitingOn: null, at: AT }];
  const record = laneEvidence(lane, reports, {
    readLandingJob: (id) => (String(id) === 'job_1'
      ? { id: 'job_1', state: 'landed', branch: 'lane-one', tip: SHA, verdict: 'green' } : null),
    readRunnerAlive: () => true,
    // unresolved: nothing records a lane's branch, and the reader this code would use answers null.
    readBranchTip: () => null,
    readOnMain: () => null,
  });
  assert.equal(record.jobs_source, 'recorded');
  assert.deepEqual(record.jobs, [{ id: 'job_1', state: 'landed', branch: 'lane-one', tip_sha: SHA, verdict: 'green', at: null }]);
  assert.equal(record.unverified_ready, false, 'a recorded job IS evidence');
  assert.equal(record.stale, false);

  // The lane's own `waiting_on` is the SECOND half of the recorded path (watchdog.js#landingJobIdOf).
  const waiting = laneEvidence(
    { ticketId: 't2', slug: 'lane-two', waitingOn: { kind: 'landing_job', id: 'job_2' } },
    [{ state: 'waiting', landingJobId: null, waitingOn: null, at: AT }],
    { readLandingJob: (id) => ({ id, state: 'queued', branch: 'lane-two', tip: null, verdict: null }) },
  );
  assert.equal(waiting.jobs_source, 'recorded');
  assert.deepEqual(waiting.jobs.map((job) => job.id), ['job_2']);
  assert.equal(waiting.unverified_ready, false, 'the lane is WAITING, not ready — and it named its job');

  // The branch half is only reachable when a caller injects the reader; with none it is null.
  const branchless = laneEvidence(lane, [{ state: 'progress', at: AT }], { readBranchTip: () => ({ branch: 'lane-one', tip_sha: SHA }) });
  assert.equal(branchless.branch, 'lane-one');
  assert.equal(branchless.jobs_source, null);
});

// =============================================================================================
// A fabricated `ready` is recorded AND delivered exactly once
// =============================================================================================

test('a ready whose RECORDED job reads `landed` is verified — no push row', async () => {
  const w = world();
  // The reader bag the app wires into `recordReport` (lib/api/programs/parts/02-handle-post.js passes
  // lib/program/watchdog-wiring.js#createLaneEvidenceReaders()'s pair in production). This is the case
  // that is indistinguishable from the fabricated one WITHOUT the record: the same `ready`,
  // the same prose — but the lane named the job it landed through, and the queue says it landed.
  const result = await recordReport(
    { ctmSessionId: TL, state: 'ready', summary: 'all tests pass; landed on main', landing_job_id: 'job_1' },
    { ...w.deps, evidenceReaders: { readLandingJob: (id) => ({ id, state: 'landed', branch: 'lane-one', tip: SHA, verdict: 'green' }) } },
  );
  assert.equal(result.unverified_ready, false, 'a recorded, landed job IS evidence');
  assert.equal(result.evidence.jobs_source, 'recorded');
  assert.deepEqual(result.evidence.jobs.map((job) => [job.id, job.state]), [['job_1', 'landed']]);
  assert.equal(Number(reportRows(w.db)[0].unverified_ready), 0, 'the row records `verified` as 0, not NULL');
  assert.equal(eventRows(w.db).length, 0, 'a verified ready rides the board — it never wakes the EM');
});

test('with the readers wired, an UNRECORDED ready is still flagged', async () => {
  const w = world();
  const result = await recordReport(
    { ctmSessionId: TL, state: 'ready', summary: 'all tests pass; landed on main' },
    { ...w.deps, evidenceReaders: { readLandingJob: () => null, readBranchTip: () => null, readOnMain: () => null } },
  );
  assert.equal(result.unverified_ready, true, 'wiring readers must not make an evidence-less ready verified');
  assert.equal(eventRows(w.db).length, 1);
});

test('fabricated "all tests pass" prose on a ready is flagged and pushed once', async () => {
  const w = world();
  const result = await recordReport(
    { ctmSessionId: TL, state: 'ready', summary: 'all tests pass; landed on main; verified twice' },
    w.deps,
  );

  // (a) the report row carries the derived verdict ...
  assert.equal(result.unverified_ready, true);
  assert.equal(result.evidence.unverified_ready, true);
  const rows = reportRows(w.db);
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].unverified_ready), 1, 'program_reports.unverified_ready is 1');

  // (b) ... and the EM gets EXACTLY ONE push row (asserted, never "≤ 1").
  const events = eventRows(w.db);
  assert.equal(events.length, 1);
  assert.equal(events[0].target_ctm_session_id, EM);
  assert.equal(events[0].state, 'pending');
  const payload = JSON.parse(events[0].payload_json);
  assert.equal(payload.reason, 'unverified_ready');
  assert.equal(payload.unverified_ready, true);
  assert.equal(payload.ticket_id, w.ticketId);
  assert.equal(verdictFor('lane.evidence', payload), 'push', 'the registry classifies this fact');
  assert.equal(events[0].next_retry_at_ms, Date.parse(AT), 'a push row is due NOW — no ride hold');

  // A SECOND ready report is a second fact (one row per report), never a duplicate of the first.
  await recordReport({ ctmSessionId: TL, state: 'ready', summary: 'still unverified' }, w.deps);
  assert.equal(eventRows(w.db).length, 2, 'one row per ready report — never two for one');
});

test('a ready the record CAN vouch for writes no event at all', async () => {
  const w = world();
  // The lane declared a push target on its own ready report: that IS evidence ("no push target").
  const result = await recordReport(
    { ctmSessionId: TL, state: 'ready', summary: 'ready to push', push: PUSH },
    w.deps,
  );
  assert.equal(result.unverified_ready, false);
  assert.equal(Number(reportRows(w.db)[0].unverified_ready), 0, 'the column is written as 0, not omitted');
  assert.equal(eventRows(w.db).length, 0, 'a verified ready rides the board — no wake');
});

// =============================================================================================
// The flag OFF is the world before this change
// =============================================================================================

test('with CTM_PROGRAM_LANE_EVIDENCE=0 the report row, the board row and the queue are unchanged', async () => {
  assert.equal(laneEvidenceEnabled(), true, 'the source default is ON');
  await withFlag('0', async () => {
    assert.equal(laneEvidenceEnabled(), false);
    const w = world();
    const result = await recordReport({ ctmSessionId: TL, state: 'ready', summary: 'all tests pass' }, w.deps);

    assert.equal(Object.prototype.hasOwnProperty.call(result, 'unverified_ready'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(result, 'evidence'), false);

    // The row is the pre-change GOLDEN, column for column — and the new column stays NULL.
    assert.deepEqual(reportRows(w.db)[0], {
      id: 1,
      ticket_id: w.ticketId,
      ctm_session_id: TL,
      state: 'ready',
      summary: 'all tests pass',
      question: null,
      // The store's own long-standing shape for an absent wait: the JSON text of null, not SQL NULL.
      waiting_on_json: 'null',
      landing_job_id: null,
      push_json: null,
      decision_json: null,
      at: AT,
      unverified_ready: null,
      criteria_json: null,
      criteria_ack: null,
    });
    assert.equal(eventRows(w.db).length, 0, 'no lane.evidence row exists with the flag off');

    const lane = buildBoard(w.db, w.programId, {}).lanes[0];
    assert.equal(Object.prototype.hasOwnProperty.call(lane, 'evidence'), false, 'no evidence key on the lane row');
  });
});

// =============================================================================================
// Every lane row carries the record, null-safe for an unreachable machine
// =============================================================================================

test('every lane row carries evidence, and the machine_unreachable badge path still renders', async () => {
  const w = world({ machineId: 'inst-box-a' });
  await recordReport({ ctmSessionId: TL, state: 'ready', summary: 'done' }, w.deps);

  catalog._resetForTests();
  catalog.configure({
    registry: {
      listMachines: () => ({
        machines: [{ instanceId: 'inst-box-a', displayName: 'box-a', url: 'http://127.0.0.1:9/x', enabled: true, health: 'unreachable' }],
        hubNetworkSuspect: false,
      }),
    },
    localSession: () => false,
    localInstanceId: 'inst-this-machine',
    ownerLineage: () => false,
    ledgerOwner: () => ({ exists: false, currentOwner: '' }),
    onChange: () => {},
    now: () => Date.now(),
    log: { warn() {}, error() {}, log() {} },
  });

  const board = buildBoard(w.db, w.programId, {});
  assert.equal(board.lanes.length, 1);
  const lane = board.lanes[0];
  assert.equal(lane.stage.badge, 'machine_unreachable', 'the badge is untouched');
  assert.equal(lane.stage.stage, 'person', 'the stage is the last thing the box told us');
  assert.equal(lane.evidence.unverified_ready, true, 'the record is computed for a remote lane too');
  assert.deepEqual(lane.evidence.jobs, []);
  assert.equal(lane.evidence.on_main, null);
  catalog._resetForTests();

  // A local lane reads the report row's OWN push target (the mapped report row does not carry it).
  const local = world();
  await recordReport({ ctmSessionId: TL, state: 'ready', summary: 'push please', push: PUSH }, local.deps);
  const localLane = buildBoard(local.db, local.programId, {}).lanes[0];
  assert.equal(localLane.evidence.unverified_ready, false, 'a declared push target is read off push_json');
});

// =============================================================================================
// The evidence read is EM-only, through the repo's ONE EM gate
// =============================================================================================

test('a non-EM caller of the evidence read is refused not_em', () => {
  const w = world();
  const board = buildBoardForEm(w.db, w.programId, EM);
  assert.ok(board, 'the program EM reads its own board');
  assert.equal(Object.prototype.hasOwnProperty.call(board.lanes[0], 'evidence'), true);

  assert.throws(
    () => buildBoardForEm(w.db, w.programId, TL),
    (error) => error instanceof ProgramError && error.code === 'not_em',
    'a TL is not the EM (lib/program/watch.js#requireEmRow, lib/program/program-ops.js#requireEm\'s rule)',
  );
  // An EM of ANOTHER program is not this program's EM either.
  const other = world();
  assert.throws(
    () => buildBoardForEm(w.db, w.programId, 'sess-stranger'),
    (error) => error.code === 'not_em',
  );
  assert.ok(other.programId);
});

// =============================================================================================
// The ready auto-close never ends an unverified lane
// =============================================================================================

test('the ready auto-close refuses an unverified ready (why:unverified) and still closes a verified one', async () => {
  const w = world();
  await recordReport({ ctmSessionId: TL, state: 'ready', summary: 'all tests pass; landed on main' }, w.deps);
  const steps = createLaneCloseSteps({ store: w.mutate, db: w.db, now: () => Date.parse(AT) + 3_600_000 });

  const lane = getLane(w.db, w.ticketId);
  const reports = latestReports(w.db, w.ticketId, 5);
  const at = Date.parse(AT) + 3_600_000; // an hour after the hand-in — well past LANE_READY_CLOSE_MS
  const refused = await steps.readyCloseStep(lane, reports, at);
  assert.equal(refused.ended, false);
  assert.equal(refused.why, 'unverified', 'the EM judges it, code does not end it');
  assert.equal(getLane(w.db, w.ticketId).ended, null, 'the lane is still open');

  // The flag off restores today's behaviour exactly: the same lane closes as it always did.
  await withFlag('0', async () => {
    const closed = await steps.readyCloseStep(getLane(w.db, w.ticketId), latestReports(w.db, w.ticketId, 5), at);
    assert.equal(closed.ended, true);
    assert.equal(closed.why, 'ready_auto_close');
  });
});

test('a ready the record CAN vouch for still auto-closes — the refusal is not a blanket stop', async () => {
  const w = world();
  // The lane declared its push target, so the record is NOT empty: the auto-close keeps working.
  await recordReport({ ctmSessionId: TL, state: 'ready', summary: 'ready to push', push: PUSH }, w.deps);
  const at = Date.parse(AT) + 3_600_000;
  const steps = createLaneCloseSteps({ store: w.mutate, db: w.db, now: () => at });
  const closed = await steps.readyCloseStep(getLane(w.db, w.ticketId), latestReports(w.db, w.ticketId, 5), at);
  assert.deepEqual(closed, { ended: true, why: 'ready_auto_close' });
});

// =============================================================================================
// A job the lane NAMED is evidence only once it LANDED
// =============================================================================================

test('a ready naming a QUEUED job is unverified, and the SAME lane verifies once that job lands', () => {
  const lane = { ticketId: 't1', slug: 'lane-one', waitingOn: null };
  const reports = [{ state: 'ready', summary: 'all tests pass; landed on main', landingJobId: 'job_1', waitingOn: null, at: AT }];
  const queued = laneEvidence(lane, reports, {
    readLandingJob: (id) => ({ id, state: 'queued', branch: 'lane-one', tip: SHA, verdict: null }),
  });
  assert.equal(queued.jobs_source, 'recorded');
  assert.deepEqual(queued.jobs.map((job) => [job.id, job.state]), [['job_1', 'queued']]);
  assert.equal(queued.unverified_ready, true, 'a job that has not landed is not a hand-in');

  // The same lane, the same report — only the queue moved.
  const landed = laneEvidence(lane, reports, {
    readLandingJob: (id) => ({ id, state: 'landed', branch: 'lane-one', tip: SHA, verdict: 'green' }),
  });
  assert.equal(landed.unverified_ready, false, 'once the job lands the lane is verified');
});

test('every non-landed state — and an unreadable record — leaves the flag where a missing job leaves it', () => {
  const lane = { ticketId: 't1', slug: 'lane-one', waitingOn: null };
  const reports = [{ state: 'ready', landingJobId: 'job_1', waitingOn: null, at: AT }];
  for (const state of ['queued', 'in_progress', 'forwarded', 'forwarding', 'failed', 'blocked', 'canceled', 'parked_conflict', null]) {
    const record = laneEvidence(lane, reports, { readLandingJob: (id) => ({ id, state }) });
    assert.equal(record.unverified_ready, true, `"${state}" is not landed`);
  }
  // The gate's own read of the same record names the job and the state the queue reported.
  assert.deepEqual(laneEvidenceGap(lane, reports, { readLandingJob: (id) => ({ id, state: 'queued' }) }),
    { missing: true, job: { id: 'job_1', state: 'queued' } });
  assert.deepEqual(laneEvidenceGap(lane, reports, { readLandingJob: (id) => ({ id, state: null }) }),
    { missing: true, job: { id: 'job_1', state: null } }, 'an unreadable state is still an unlanded job');
  assert.deepEqual(laneEvidenceGap(lane, reports, { readLandingJob: (id) => ({ id, state: 'landed' }) }),
    { missing: false, job: null });
  // …and a report that declared a push target is never a gap, whatever the job says.
  assert.deepEqual(laneEvidenceGap(lane, [{ ...reports[0], push: PUSH }], { readLandingJob: () => null }),
    { missing: false, job: null });
});

test('a ready beside a queued job is flagged on the row and pushed once; the board re-reads it live', async () => {
  const w = world();
  const queued = { readLandingJob: (id) => ({ id, state: 'queued', branch: 'lane-one', tip: SHA, verdict: null }) };
  const result = await recordReport(
    { ctmSessionId: TL, state: 'ready', summary: 'all tests pass', landing_job_id: 'job_1' },
    { ...w.deps, evidenceReaders: queued },
  );
  assert.equal(result.unverified_ready, true, 'the report row records the flag');
  assert.equal(Number(reportRows(w.db)[0].unverified_ready), 1);
  assert.equal(eventRows(w.db).length, 1, 'and the EM gets exactly one lane.evidence push');

  // The board DERIVES the record live, so the same lane reads verified the moment the job lands.
  const board = buildBoard(w.db, w.programId, {
    evidenceReaders: { readLandingJob: (id) => ({ id, state: 'landed', branch: 'lane-one', tip: SHA, verdict: 'green' }) },
  });
  assert.equal(board.lanes[0].evidence.unverified_ready, false);
  assert.deepEqual(board.lanes[0].evidence.jobs.map((job) => [job.id, job.state]), [['job_1', 'landed']]);
});

test('the 30-minute ready auto-close still closes a lane whose job LANDED and refuses one whose job has not', async () => {
  const at = Date.parse(AT) + 3_600_000; // an hour after the hand-in — well past LANE_READY_CLOSE_MS
  const jobReader = (state) => (id) => ({ id, state, branch: 'lane-one', tip: SHA, verdict: null });

  // (a) landed → today's auto-close, unchanged (the fix must not break it).
  const landedWorld = world();
  await recordReport({ ctmSessionId: TL, state: 'ready', summary: 'ready', landing_job_id: 'job_1' },
    { ...landedWorld.deps, evidenceReaders: { readLandingJob: jobReader('landed') } });
  const landedSteps = createLaneCloseSteps({
    store: landedWorld.mutate, db: landedWorld.db, now: () => at,
    evidenceReaders: { readLandingJob: jobReader('landed') },
  });
  assert.deepEqual(
    await landedSteps.readyCloseStep(getLane(landedWorld.db, landedWorld.ticketId),
      latestReports(landedWorld.db, landedWorld.ticketId, 5), at),
    { ended: true, why: 'ready_auto_close' },
  );

  // (b) queued → the lane is never auto-closed, and the reason is the record's own flag.
  const queuedWorld = world();
  await recordReport({ ctmSessionId: TL, state: 'ready', summary: 'ready', landing_job_id: 'job_1' },
    { ...queuedWorld.deps, evidenceReaders: { readLandingJob: jobReader('queued') } });
  const queuedSteps = createLaneCloseSteps({
    store: queuedWorld.mutate, db: queuedWorld.db, now: () => at,
    evidenceReaders: { readLandingJob: jobReader('queued') },
  });
  const refused = await queuedSteps.readyCloseStep(getLane(queuedWorld.db, queuedWorld.ticketId),
    latestReports(queuedWorld.db, queuedWorld.ticketId, 5), at);
  assert.equal(refused.ended, false);
  assert.equal(refused.why, 'unverified', 'the EM judges it, code does not end it');
});

// =============================================================================================
// The EM board's
// `final_review` line — server payload only, present ONLY for a lane the marker or its own review rows
// say is final-policy, so every other lane row is byte-for-byte what it was.
// =============================================================================================

/** A minimal `lane_final_reviews` on the world's own throwaway handle (the boot catalog owns the real DDL). */
function withFinalReviews(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS lane_final_reviews (
    id TEXT PRIMARY KEY, ticket_id TEXT, round INTEGER, head TEXT, state TEXT, verdict TEXT,
    worker_ctm_session_id TEXT, worker_generation INTEGER, reviewer_mode TEXT, reviewer_model TEXT,
    confidence INTEGER, escalated_trigger TEXT, requested_at TEXT, settled_at TEXT)`);
}

test('a final-policy lane row carries review_policy + final_review', () => {
  const w = world();
  const board = buildBoard(w.db, w.programId, {
    ...w.deps, readReviewPolicy: (lane) => (lane.ticketId === w.ticketId ? 'final' : null),
  });
  const row = board.lanes[0];
  assert.equal(row.review_policy, 'final');
  assert.deepEqual(row.final_review, { policy: 'final', rounds: 0, last_verdict: null, escalated_trigger: null });
});

test('a non-final-policy lane row carries neither field (byte-for-byte)', () => {
  const w = world();
  const board = buildBoard(w.db, w.programId, w.deps);
  assert.equal(Object.prototype.hasOwnProperty.call(board.lanes[0], 'review_policy'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(board.lanes[0], 'final_review'), false);
});

test('the review rows alone make a lane final-policy; the line counts rounds, verdict and trigger', () => {
  const w = world();
  withFinalReviews(w.db);
  const ins = w.db.prepare(`INSERT INTO lane_final_reviews (id, ticket_id, round, head, state, verdict,
    worker_ctm_session_id, reviewer_mode, escalated_trigger, requested_at, settled_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  ins.run('z1', w.ticketId, 1, 'a', 'done', 'request_changes', 'rvz', 'fresh', null, AT, AT);
  ins.run('z2', w.ticketId, 2, 'b', 'done', 'approve', 'rvz', 'warm', 'T4', AT, AT);
  const board = buildBoard(w.db, w.programId, w.deps);
  const row = board.lanes[0];
  assert.equal(row.review_policy, 'final');
  assert.deepEqual(row.final_review, { policy: 'final', rounds: 2, last_verdict: 'approve', escalated_trigger: 'T4' });
});

test('a non-final marker policy publishes review_policy but no final_review', () => {
  const w = world();
  const board = buildBoard(w.db, w.programId, { ...w.deps, readReviewPolicy: () => 'checkpoint' });
  assert.equal(board.lanes[0].review_policy, 'checkpoint');
  assert.equal(Object.prototype.hasOwnProperty.call(board.lanes[0], 'final_review'), false);
});

test('a reader that throws leaves the fields absent and never fails the board', () => {
  const w = world();
  const board = buildBoard(w.db, w.programId, {
    ...w.deps, readReviewPolicy: () => { throw new Error('marker unreadable'); },
  });
  assert.equal(Object.prototype.hasOwnProperty.call(board.lanes[0], 'review_policy'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(board.lanes[0], 'final_review'), false);
});
