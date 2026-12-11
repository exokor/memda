'use strict';

// @test-inputs: ../lib/program/lane-criteria.js ../lib/program/lane-criteria-flag.js ../lib/storage/program-criteria-store.js ../lib/program/lane-create.js ../lib/program/report.js ../lib/program/board.js ../lib/migrations/v64-program-store.js ../lib/storage/program-store.js ../lib/api/programs/parts/02-handle-post.js

// THE DEFINITION OF DONE AT HANDOFF — the criteria the EM agrees when it
// creates a lane, rendered into the brief as `C1..Cn`, PLAYED BACK by the lane's first report
// (`ack_criteria` / `criteria_unacked`) and MAPPED by its ready report (`criteria:[{id, met, evidence}]`,
// with `met:null` = unreported, distinct from `false`), plus the board row that reads them.
//
// TIER: unit, over the REAL store on an in-memory better-sqlite3 handle (no port, no process, nothing
// written in the tree), through the real doors: `createLane` (with `launch` spied and the
// workspace classified by a stub, exactly as tests/program-lane-create.test.js drives it), the real
// `recordReport`, and the real `buildBoard`. The flag is set inside a test body and restored in
// `finally`, never at module level.
//
// THE END-TO-END TEST IS THE POINT ("nothing half-wired"): a create that carries
// `done_criteria` writes `program_lanes.done_criteria_json` through the store, renders the block into the
// brief the launch receives, and a later READY report that maps each criterion writes
// `program_reports.criteria_json` / `criteria_ack` through the same store — so the board read is the
// whole loop, from the EM's words to the EM's board, with no fixture writing the columns by hand.

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createLane } = require('../lib/program/lane-create');
const { recordReport } = require('../lib/program/report');
const { buildBoard } = require('../lib/program/board');
const { renderLaneBrief } = require('../lib/program/lane-create');
const { ProgramError } = require('../lib/program/staffing');
const { readLaneCriteria, readLaneCriteriaReports, serializeCriteria } = require('../lib/storage/program-criteria-store');
const { ENSURE_ONLY_COLUMNS } = require('../lib/migrations/v64-program-store');
const criteria = require('../lib/program/lane-criteria');

const AT = '2026-11-16T21:00:00.000Z';
const EM = 'sess-em';
const LANE_SESSION = 'sess-lane-one';
const PROSE = 'all tests pass; landed on main';
const LINES = [
  'The lane-end gate refuses completed_unverified when the evidence record is empty',
  'The refusal is 409 and its body names the three ways to satisfy it',
];

const OPEN_DBS = [];
after(() => {
  for (const db of OPEN_DBS) db.close();
});

/** The flag is set for ONE body and restored, never at module level. AWAITED, not returned. */
async function withFlag(value, fn) {
  const saved = process.env.CTM_PROGRAM_DONE_CRITERIA;
  process.env.CTM_PROGRAM_DONE_CRITERIA = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_PROGRAM_DONE_CRITERIA;
    else process.env.CTM_PROGRAM_DONE_CRITERIA = saved;
  }
}

async function refusalOf(fn) {
  try {
    await fn();
  } catch (error) {
    assert.ok(error instanceof ProgramError, `expected a ProgramError, got ${error && error.stack}`);
    return error;
  }
  throw new Error('expected the call to refuse, but it resolved');
}

/** One program, its EM and one lane, over an in-memory handle with the store ops recorded. */
function world() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const calls = [];
  const mutate = (op, args) => { calls.push([op, args]); return store.mutate(op, args); };
  const programId = store.mutate('programCreate', {
    slug: 'prog-criteria', title: 'Program Criteria', emCtmSessionId: EM, charterJson: '{}', createdAt: AT,
  }).id;
  store.mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: AT });
  const ctmSessionId = LANE_SESSION;
  const ticketId = store.mutate('programLaneCreate', {
    programId, slug: 'lane-one', title: 'lane-one', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 's', sourceMd: 'src', repoRoot: '/repo', ctmSessionId, createdAt: AT, harness: 'claude-code',
    modelChoice: { model: 'opus-4-5', effort: 'high' },
  }).ticket_id;
  store.mutate('programMemberUpsert', { ctmSessionId, programId, role: 'tl', ticketId, joinedAt: AT });
  return { db, store, calls, mutate, programId, ticketId, ctmSessionId, deps: { db, mutate, now: () => new Date(AT) } };
}

/** The lane's stored criteria, read the way the report/board path reads them (never a raw fixture). */
const storedCriteria = (w) => readLaneCriteria(w.db, w.ticketId);

function report(w, input) {
  return recordReport({ ctmSessionId: w.ctmSessionId, ...input }, w.deps);
}

/** The args the report recorder handed `programReportAppend` — what the store's column list reads. */
function appendArgs(w) {
  const call = [...w.calls].reverse().find(([op]) => op === 'programReportAppend');
  return call ? call[1] : null;
}

const STAFFING = Object.freeze({
  v: 1,
  em: {},
  tl: { 'claude-code': { model: 'claude-opus-4-5', effort: 'high' } },
  placement: { prefer_not: [] },
  set_by: [],
});

/**
 * The create DOOR over the same store: a program, its EM, one machine, the launch spied and the
 * workspace classified by a stub (a `folder` lane writes nothing at all — lib/program/lane-workspace.js
 * returns the record without touching the filesystem unless the folder is `fresh`).
 */
function door() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const programId = store.mutate('programCreate', {
    slug: 'prog-door', title: 'Program Door', emCtmSessionId: EM, charterJson: '{}', createdAt: AT,
  }).id;
  store.mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: AT });
  const launched = [];
  const deps = {
    db,
    mutate: (op, args) => store.mutate(op, args),
    staffingDeps: { getSetting: (key, def) => (key === 'staffing_defaults' ? STAFFING : def), listModelOptions: async () => [] },
    machines: [{
      id: '', healthy: true, harnesses: { 'claude-code': { installed: true, authed: true } }, repos: [],
      sample: { load1: 1, cores: 10, memUsedBytes: 4 * 1024 ** 3, memTotalBytes: 16 * 1024 ** 3, tasks: { running: 2 } },
    }],
    launch: async (request) => { launched.push(request); return { ok: true, ctm_session_id: LANE_SESSION }; },
    classifyLaneWorkspace: async () => ({ kind: 'folder', path: '/tmp/ctm-lane-criteria-door' }),
    now: () => new Date(AT),
  };
  return { db, store, programId, launched, deps };
}

// =============================================================================================
// The create bounds, refused `invalid_request` with `field:'done_criteria'`
// =============================================================================================

test('done_criteria is bounded at 8 lines of 200 characters, and the ids are C1..Cn in order', () => {
  assert.deepEqual(criteria.parseDoneCriteria(undefined), [], 'no criteria is a legal create (CTM never makes them mandatory)');
  assert.deepEqual(criteria.parseDoneCriteria([]), []);
  assert.deepEqual(criteria.parseDoneCriteria(LINES), [
    { id: 'C1', text: LINES[0] },
    { id: 'C2', text: LINES[1] },
  ], 'ids follow the EM\'s order, verbatim — never sorted, never re-wrapped');

  const nine = Array.from({ length: 9 }, (_, i) => `line ${i}`);
  assert.throws(() => criteria.parseDoneCriteria(nine), (error) => {
    assert.equal(error.code, 'invalid_request');
    assert.equal(error.field, 'done_criteria');
    assert.match(error.message, /at most 8/);
    return true;
  });
  assert.throws(() => criteria.parseDoneCriteria(['x'.repeat(201)]), (error) => {
    assert.equal(error.code, 'invalid_request');
    assert.equal(error.field, 'done_criteria');
    assert.match(error.message, /longer than 200/);
    return true;
  });
  // A boundary that is exactly at the cap is accepted, and a blank line is refused rather than dropped
  // (silently dropping a criterion would leave the TL one line short of what the EM agreed).
  assert.equal(criteria.parseDoneCriteria(['y'.repeat(200)]).length, 1);
  assert.throws(() => criteria.parseDoneCriteria(['ok', '   ']), (error) => error.field === 'done_criteria');
  assert.throws(() => criteria.parseDoneCriteria(['ok', 7]), (error) => error.field === 'done_criteria');
  assert.throws(() => criteria.parseDoneCriteria('one line'), (error) => error.field === 'done_criteria');
});

test('the create DOOR refuses a malformed done_criteria before any write, and writes nothing', async () => {
  const w = door();
  const lanesBefore = w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n;
  const error = await refusalOf(() => createLane({
    program_id: w.programId, caller_session_id: EM, slug: 'lane-bad', lane_class: 'implementation',
    why_session: 'multi_wp', scope_md: 's', source_md: 'src', repo_root: '/repo', done_criteria: Array.from({ length: 9 }, (_, i) => `l${i}`),
  }, w.deps));
  assert.equal(error.code, 'invalid_request');
  assert.equal(error.field, 'done_criteria');
  assert.equal(w.launched.length, 0, 'nothing launched');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, lanesBefore, 'no lane row');
});

// =============================================================================================
// The brief renders C1..Cn verbatim and in order, plus the ONE instruction line
// =============================================================================================

test('renderLaneBrief renders the criteria verbatim, in order, under one "Definition of done" block', () => {
  const parsed = criteria.parseDoneCriteria(LINES);
  const brief = renderLaneBrief({
    program: { id: 'prg_1', label: 'Program Criteria', title: 'Program Criteria' },
    laneSlug: 'lane-one', ticketId: 'lane_1', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'the scope', sourceMd: 'the source', rulings: [], modelChoice: { model: 'm', tier: 'default' },
    harness: 'claude-code', machine: 'hub', workspace: { kind: 'git', path: '/repo/lane-one', branch: 'lane-one-abc123' },
    criteria: parsed,
  });
  const lines = brief.split('\n');
  const heading = lines.indexOf('## Definition of done');
  assert.ok(heading > 0, 'the brief carries one "Definition of done" block');
  assert.equal(lines[heading + 1], `C1. ${LINES[0]}`, 'C1 is the EM\'s first line, verbatim');
  assert.equal(lines[heading + 2], `C2. ${LINES[1]}`, 'C2 is the EM\'s second line, verbatim — order preserved');
  assert.equal(lines[heading + 4],
    "Your first report plays these back: pass ack_criteria:true (or a counter-proposal in summary). Your ready report maps each one: criteria:[{id:'C1', met:true|false, evidence:'…'}].",
    'and the ONE instruction line that says how they are played back');

  // A lane with no criteria renders NO block at all — the brief is then the earlier brief exactly.
  const bare = renderLaneBrief({
    program: { id: 'prg_1', label: 'Program Criteria' }, laneSlug: 'lane-one', ticketId: 'lane_1',
    laneClass: 'implementation', whySession: 'multi_wp', scopeMd: 'the scope', sourceMd: 'the source',
    rulings: [], modelChoice: { model: 'm', tier: 'default' }, harness: 'claude-code', machine: 'hub',
    workspace: { kind: 'git', path: '/repo/lane-one', branch: 'lane-one-abc123' },
  });
  assert.equal(bare.includes('Definition of done'), false);
  assert.equal(bare.includes('ack_criteria'), false);
  // The block is the ONLY difference: removing it from the criteria brief gives the bare brief back,
  // character for character (a lane with no criteria gets exactly the pre-change brief).
  const block = `${criteria.criteriaBriefLines(parsed).join('\n')}\n`;
  assert.equal(brief.replace(block, ''), bare, 'the Definition-of-done block is the only difference the criteria make');
});

// =============================================================================================
// The WHOLE loop through the real doors: create → brief → report → board
// =============================================================================================

test('a create with done_criteria, then a ready report with criteria, shows the stored criteria on the board', async () => {
  const w = door();

  // 1. The EM creates the lane with the definition of done.
  const created = await createLane({
    program_id: w.programId, caller_session_id: EM, slug: 'lane-alpha', lane_class: 'implementation',
    why_session: 'multi_wp', scope_md: 'Land the alpha piece.', source_md: 'source bytes',
    repo_root: '/repo', done_criteria: LINES,
  }, w.deps);

  // …the lane row carries them (the store wrote the column — no fixture did).
  assert.deepEqual(storedCriteria({ db: w.db, ticketId: created.ticket_id }), [
    { id: 'C1', text: LINES[0] }, { id: 'C2', text: LINES[1] },
  ], 'program_lanes.done_criteria_json holds the EM\'s lines, in order');
  assert.equal(w.db.prepare('SELECT done_criteria_json FROM program_lanes WHERE ticket_id = ?').get(created.ticket_id).done_criteria_json,
    serializeCriteria(criteria.parseDoneCriteria(LINES)), 'stored as the one shape the store leaf defines');
  // …and the brief the launch received renders them (end to end).
  assert.equal(w.launched.length, 1);
  assert.ok(w.launched[0].briefText.includes(`## Definition of done\nC1. ${LINES[0]}\nC2. ${LINES[1]}`),
    'the launched lane\'s brief carries the block, verbatim and in order');
  assert.ok(w.launched[0].briefText.includes("Your first report plays these back: pass ack_criteria:true"),
    'and the instruction line the TL acts on');

  // 2. The lane reports READY, playing the criteria back and mapping each one.
  const reported = await report(
    { ...w, ticketId: created.ticket_id, ctmSessionId: LANE_SESSION, deps: { db: w.db, mutate: w.deps.mutate, now: () => new Date(AT) } },
    {
      state: 'ready', summary: 'handed in', ack_criteria: true,
      criteria: [
        { id: 'C1', met: true, evidence: 'tests/program-lane-criteria.test.js' },
        { id: 'C2', met: false, evidence: 'no 409 assertion yet' },
      ],
    },
  );
  assert.equal(reported.criteria_reported, 2);
  assert.equal(reported.criteria_unacked, false, 'the playback was made');

  // …the report row carries the mapping and the ack (again: the store, not the test, wrote them).
  const row = w.db.prepare('SELECT criteria_json, criteria_ack, state FROM program_reports WHERE id = ?').get(reported.report_id);
  assert.equal(row.state, 'ready');
  assert.equal(row.criteria_ack, 1, 'program_reports.criteria_ack records the playback');
  assert.deepEqual(JSON.parse(row.criteria_json), [
    { id: 'C1', met: true, evidence: 'tests/program-lane-criteria.test.js' },
    { id: 'C2', met: false, evidence: 'no 409 assertion yet' },
  ], 'program_reports.criteria_json holds the mapping verbatim, `met:false` included');

  // 3. The board shows the EM what came back — the line it wrote and the lane's own answer.
  const lane = buildBoard(w.db, w.programId).lanes.find((r) => r.ticket_id === created.ticket_id);
  assert.deepEqual(lane.criteria, [
    { id: 'C1', text: LINES[0], met: true, evidence: 'tests/program-lane-criteria.test.js' },
    { id: 'C2', text: LINES[1], met: false, evidence: 'no 409 assertion yet' },
  ], 'the board carries the EM\'s text beside what the lane reported');
  assert.equal(lane.criteria_acked, true, 'and the playback');

  // 4. A criterion the lane never mentions reads `met:null` — unreported, NOT `false`.
  const w2 = door();
  const created2 = await createLane({
    program_id: w2.programId, caller_session_id: EM, slug: 'lane-beta', lane_class: 'implementation',
    why_session: 'multi_wp', scope_md: 's', source_md: 'src', repo_root: '/repo', done_criteria: LINES,
  }, w2.deps);
  const partial = await report(
    { ...w2, ticketId: created2.ticket_id, ctmSessionId: LANE_SESSION, deps: { db: w2.db, mutate: w2.deps.mutate, now: () => new Date(AT) } },
    { state: 'ready', summary: 'half', criteria: [{ id: 'C1', met: true, evidence: 'commit 41' }] },
  );
  assert.equal(partial.criteria_reported, 1);
  assert.equal(partial.criteria_unacked, true, 'no playback on the first report — recorded, not refused');
  const partialLane = buildBoard(w2.db, w2.programId).lanes.find((r) => r.ticket_id === created2.ticket_id);
  assert.deepEqual(partialLane.criteria.map((r) => [r.id, r.met]), [['C1', true], ['C2', null]],
    'the unmapped criterion is `null` — distinct from `false`');
  assert.equal(partialLane.criteria_acked, false);
});

// =============================================================================================
// The playback: recorded on the first report, NEVER a refusal
// =============================================================================================

test('the lane\'s FIRST report without ack_criteria records criteria_unacked (and is not refused)', async () => {
  const w = world();
  w.db.prepare('UPDATE program_lanes SET done_criteria_json = ? WHERE ticket_id = ?')
    .run(serializeCriteria(criteria.parseDoneCriteria(LINES)), w.ticketId);

  const result = await report(w, { state: 'progress', summary: PROSE });
  assert.equal(result.criteria_unacked, true, 'the omission is recorded');
  assert.equal(result.criteria_reported, 0);
  const appended = appendArgs(w);
  assert.equal(appended.criteriaAck, null, 'no ack reached the report row');
  assert.equal(appended.criteriaJson, null, 'no mapping reached the report row');
  // The report was ACCEPTED: a row exists, the stage moved, nothing was refused.
  assert.ok(result.report_id, 'the report was written');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_reports WHERE ticket_id = ?').get(w.ticketId).n, 1);
  assert.equal(readLaneCriteriaReports(w.db, w.ticketId).ack, false, 'nothing was played back');
});

test('a first report WITH ack_criteria:true records the ack and clears criteria_unacked', async () => {
  const w = world();
  w.db.prepare('UPDATE program_lanes SET done_criteria_json = ? WHERE ticket_id = ?')
    .run(serializeCriteria(criteria.parseDoneCriteria(LINES)), w.ticketId);

  const result = await report(w, { state: 'progress', summary: PROSE, ack_criteria: true });
  assert.equal(result.criteria_unacked, false);
  assert.equal(appendArgs(w).criteriaAck, 1, 'the playback reaches the report row');
  assert.equal(readLaneCriteriaReports(w.db, w.ticketId).ack, true, 'and reads back off the row');
});

test('a lane with NO criteria never records criteria_unacked, and a later report is not checked', async () => {
  const bare = world();
  const first = await report(bare, { state: 'progress', summary: PROSE });
  assert.equal(first.criteria_unacked, false, 'nothing was agreed, so nothing can be unacked');

  // A lane WITH criteria: only the FIRST report answers for the playback — a later progress report is
  // not re-checked (only the lane's first report after creation is).
  const w = world();
  w.db.prepare('UPDATE program_lanes SET done_criteria_json = ? WHERE ticket_id = ?')
    .run(serializeCriteria(criteria.parseDoneCriteria(LINES)), w.ticketId);
  await report(w, { state: 'progress', summary: 'first', ack_criteria: true });
  const second = await report(w, { state: 'progress', summary: 'second' });
  assert.equal(second.criteria_unacked, false, 'the ack was already made');
});

test('ack_criteria is not a truthy read — only `true` is the playback', async () => {
  const w = world();
  w.db.prepare('UPDATE program_lanes SET done_criteria_json = ? WHERE ticket_id = ?')
    .run(serializeCriteria(criteria.parseDoneCriteria(LINES)), w.ticketId);
  const result = await report(w, { state: 'progress', summary: PROSE, ack_criteria: 'yes' });
  assert.equal(result.criteria_unacked, true, 'a string is not a playback');
  assert.equal(appendArgs(w).criteriaAck, null);
});

// =============================================================================================
// An unknown/malformed/mistyped id is refused `invalid_request` (field criteria)
// =============================================================================================

test('an unknown, malformed, duplicated or mistyped criterion id is refused invalid_request (field criteria)', async () => {
  const w = world();
  w.db.prepare('UPDATE program_lanes SET done_criteria_json = ? WHERE ticket_id = ?')
    .run(serializeCriteria(criteria.parseDoneCriteria(LINES)), w.ticketId);
  const before = w.db.prepare('SELECT COUNT(*) AS n FROM program_reports').get().n;

  for (const bad of [
    [{ id: 'C9', met: true }],               // not this lane's criterion
    [{ id: 'c1', met: true }],               // malformed (lowercase)
    [{ id: 'C1.', met: true }],              // malformed
    [{ id: 'C123', met: true }],             // malformed (three digits)
    [{ id: 'C1', met: 'true' }],             // a string is not a boolean
    [{ id: 'C1' }],                          // `met` is required on a row
    [{ id: 'C1', met: true }, { id: 'C1', met: false }], // a repeat
  ]) {
    const error = await refusalOf(() => report(w, { state: 'ready', summary: PROSE, criteria: bad }));
    assert.equal(error.code, 'invalid_request', `${JSON.stringify(bad)} is refused`);
    assert.equal(error.field, 'criteria');
  }
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_reports').get().n, before,
    'a refused report writes nothing at all');
});

test('criteria rows are bounded at 20 and the evidence at 500 characters', async () => {
  const w = world();
  w.db.prepare('UPDATE program_lanes SET done_criteria_json = ? WHERE ticket_id = ?')
    .run(serializeCriteria(criteria.parseDoneCriteria(LINES)), w.ticketId);

  const many = Array.from({ length: 21 }, (_, i) => ({ id: `C${i + 1}`, met: true }));
  const overRows = await refusalOf(() => report(w, { state: 'ready', summary: PROSE, criteria: many }));
  assert.equal(overRows.code, 'invalid_request');
  assert.equal(overRows.field, 'criteria');
  assert.match(overRows.message, /at most 20/);

  const overEvidence = await refusalOf(() => report(w, {
    state: 'ready', summary: PROSE, criteria: [{ id: 'C1', met: true, evidence: 'e'.repeat(501) }],
  }));
  assert.equal(overEvidence.code, 'invalid_request');
  assert.equal(overEvidence.field, 'criteria');
  assert.match(overEvidence.message, /longer than 500/);
  assert.equal(criteria.parseCriteriaRows([{ id: 'C1', met: true, evidence: 'e'.repeat(500) }], ['C1']).length, 1,
    'exactly 500 characters is inside the bound');
});

// =============================================================================================
// A lane with no criteria, and a database that predates the columns
// =============================================================================================

test('a lane with no criteria carries an empty list and a false ack — never a missing key', () => {
  const w = world();
  const lane = buildBoard(w.db, w.programId).lanes.find((row) => row.ticket_id === w.ticketId);
  assert.deepEqual(lane.criteria, []);
  assert.equal(lane.criteria_acked, false);
  assert.equal(storedCriteria(w).length, 0);
  assert.equal(readLaneCriteriaReports(w.db, w.ticketId).ack, false);
});

test('a database that predates the columns answers "no criteria" instead of throwing', () => {
  const w = world();
  w.db.exec('ALTER TABLE program_lanes DROP COLUMN done_criteria_json');
  w.db.exec('ALTER TABLE program_reports DROP COLUMN criteria_json');
  w.db.exec('ALTER TABLE program_reports DROP COLUMN criteria_ack');
  assert.deepEqual(readLaneCriteria(w.db, w.ticketId), []);
  assert.deepEqual(readLaneCriteriaReports(w.db, w.ticketId), { rows: [], ack: false, report_id: null, at: null });
  const lane = buildBoard(w.db, w.programId).lanes.find((row) => row.ticket_id === w.ticketId);
  assert.deepEqual(lane.criteria, [], 'the board degrades to "this lane has no criteria"');
  assert.equal(lane.criteria_acked, false);
});

// =============================================================================================
// Flag off: create/report payloads, the brief and the board are byte-identical to today
// =============================================================================================

test('with CTM_PROGRAM_DONE_CRITERIA=0 the create payload, the brief and the board gain nothing', async () => {
  await withFlag('0', async () => {
    const w = world();
    const lane = buildBoard(w.db, w.programId).lanes.find((row) => row.ticket_id === w.ticketId);
    assert.equal(Object.prototype.hasOwnProperty.call(lane, 'criteria'), false, 'no board key with the flag off');
    assert.equal(Object.prototype.hasOwnProperty.call(lane, 'criteria_acked'), false);

    const result = await report(w, {
      state: 'ready', summary: PROSE, ack_criteria: true,
      criteria: [{ id: 'C1', met: true, evidence: 'x' }],
    });
    assert.equal(Object.prototype.hasOwnProperty.call(result, 'criteria_reported'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(result, 'criteria_unacked'), false);
    const appended = appendArgs(w);
    assert.equal(appended.criteriaJson, undefined, 'the flag off ⇒ the report payload is the earlier payload');
    assert.equal(appended.criteriaAck, undefined);
  });
});

test('the flag off does not refuse a malformed criteria array (it never looks at it)', async () => {
  await withFlag('0', async () => {
    const w = world();
    // Under the flag this is refused invalid_request; with the flag off the field is not read at
    // all — the report is the report CTM wrote before this change.
    const result = await report(w, { state: 'ready', summary: PROSE, criteria: [{ id: 'nonsense', met: 'maybe' }] });
    assert.ok(result.report_id, 'the report was written exactly as before');
  });
});

test('the flag off stores no criteria on a create that names them', async () => {
  await withFlag('0', async () => {
    const w = door();
    const created = await createLane({
      program_id: w.programId, caller_session_id: EM, slug: 'lane-off', lane_class: 'implementation',
      why_session: 'multi_wp', scope_md: 's', source_md: 'src', repo_root: '/repo', done_criteria: LINES,
    }, w.deps);
    assert.equal(w.launched[0].briefText.includes('Definition of done'), false, 'the brief is the earlier brief');
    assert.equal(
      w.db.prepare('SELECT done_criteria_json FROM program_lanes WHERE ticket_id = ?').get(created.ticket_id).done_criteria_json,
      null,
      'and nothing was stored',
    );
  });
});

test('the flag defaults ON in source (boolFlag(name, true)), and its read is per-call', async () => {
  const saved = process.env.CTM_PROGRAM_DONE_CRITERIA;
  try {
    delete process.env.CTM_PROGRAM_DONE_CRITERIA;
    assert.equal(require('../lib/program/lane-criteria-flag').doneCriteriaEnabled(), true, 'unset ⇒ ON');
    process.env.CTM_PROGRAM_DONE_CRITERIA = '0';
    assert.equal(require('../lib/program/lane-criteria-flag').doneCriteriaEnabled(), false, "0 ⇒ OFF");
    process.env.CTM_PROGRAM_DONE_CRITERIA = '';
    assert.equal(require('../lib/program/lane-criteria-flag').doneCriteriaEnabled(), true, "'' ⇒ ON (the source default)");
  } finally {
    if (saved === undefined) delete process.env.CTM_PROGRAM_DONE_CRITERIA;
    else process.env.CTM_PROGRAM_DONE_CRITERIA = saved;
  }
});

test('the migration declares the three ensure-only columns', () => {
  const declared = ENSURE_ONLY_COLUMNS.map((row) => row.join(' '));
  assert.ok(declared.includes('program_lanes done_criteria_json TEXT'), 'program_lanes.done_criteria_json');
  assert.ok(declared.includes('program_reports criteria_json TEXT'), 'program_reports.criteria_json');
  assert.ok(declared.includes('program_reports criteria_ack INTEGER'), 'program_reports.criteria_ack');
});
