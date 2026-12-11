'use strict';

// @test-inputs: ../lib/program/program-ops.js ../lib/program/lane-end-gate-flag.js ../lib/program/lane-evidence.js ../lib/program/report.js ../lib/storage/program-store.js ../lib/program/store-read.js ../lib/api/programs/parts/02-handle-post.js ../bin/program-oversight-census.js

// THE
// LANE-END GATE — "completed" is a claim about work, so CTM checks it against state it already owns
// (the record in lib/program/lane-evidence.js) before a lane stops being counted.
//
// The six acceptance criteria each get their own test below, plus a meta-test:
// a lane whose prose says "all tests pass; landed on main" with nothing checkable behind it
// — and the three ways OUT of the refusal. Everything is driven over an
// IN-MEMORY better-sqlite3 handle through the real store, so this file spawns no process, binds no
// port and writes nothing in the tree; the flag is set inside a test body and restored in
// `finally`, never at module level.
//
// ONE READING WORTH NAMING: the gate's push clause is read off the report ROW
// (`program_reports.push_json`), because lib/program/store-read.js#toReportRow drops that column — so
// The push case passes NO reader at all and still proves the production wiring works
// (lib/api/programs/parts/02-handle-post.js#programOpsDeps hands the door `createLaneEvidenceReaders()`,
// which has no push reader, and the gate supplies its own from the store).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { getLane } = require('../lib/program/store-read');
const { laneEnd, LANE_END_OUTCOMES } = require('../lib/program/program-ops');
const { recordReport } = require('../lib/program/report');
const { ProgramError } = require('../lib/program/staffing');
const { handlePostLaneEnd } = require('../lib/api/programs/parts/02-handle-post');
const census = require('../bin/program-oversight-census');

const AT = '2026-11-16T21:00:00.000Z';
const EM = 'sess-em';
const TL = 'sess-tl';
const SHA = 'ca3ad991f56ba65ff9f03b02f7a354e8bca5fae2';
const PUSH = { remote_url: 'https://example.test/repo.git', ref: 'refs/heads/lane-one', sha: SHA };
const PROSE = 'all tests pass; landed on main; verified twice';

const OPEN_DBS = [];
const TEMP_DIRS = [];
after(() => {
  for (const db of OPEN_DBS) db.close();
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * The flag is set for ONE body and restored, never at module level. AWAITED (`await fn()`),
 * not `return fn()`: an async body would otherwise resume after its first `await` with the value
 * already restored — the flag would be ON past the first read.
 */
async function withFlag(value, fn) {
  const saved = process.env.CTM_PROGRAM_LANE_END_GATE;
  process.env.CTM_PROGRAM_LANE_END_GATE = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_PROGRAM_LANE_END_GATE;
    else process.env.CTM_PROGRAM_LANE_END_GATE = saved;
  }
}

/** One program, its EM and one lane — the smallest world this test needs. */
function world({ db } = {}) {
  const handle = db || new Database(':memory:');
  if (!db) OPEN_DBS.push(handle);
  const store = createProgramStore({ getCoreDb: () => handle });
  store.ensureOnce(handle);
  const mutate = (op, args) => store.mutate(op, args);
  const programId = store.mutate('programCreate', {
    slug: 'prog-gate', title: 'Program Gate', emCtmSessionId: EM, charterJson: '{}', createdAt: AT,
  }).id;
  store.mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: AT });
  const calls = { close: [] };
  const deps = {
    db: handle,
    mutate,
    now: () => new Date(AT),
    // The close verdict: recorded, never reached by a refused end.
    closeLaneRuntime: async (id, opts) => { calls.close.push([id, opts]); return { state: 'closed' }; },
  };
  return { db: handle, store, mutate, deps, calls, programId, sessions: new Map() };
}

function addLane(w, { slug = 'lane-one' } = {}) {
  const ctmSessionId = `sess-tl-${slug}`; // one session per lane: the member row resolves the lane
  const ticketId = w.store.mutate('programLaneCreate', {
    programId: w.programId, slug, title: `prog-gate/${slug}`, laneClass: 'implementation',
    whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: '/repo', ctmSessionId,
    createdAt: AT, harness: 'claude-code', modelChoice: { model: 'opus-4-5', effort: 'high' },
  }).ticket_id;
  // The lane's own session is a MEMBER of the program (role 'tl') — what lib/program/report.js
  // #recordReport's `not_a_program_session` check reads.
  w.store.mutate('programMemberUpsert', { ctmSessionId, programId: w.programId, role: 'tl', ticketId, joinedAt: AT });
  w.sessions.set(ticketId, ctmSessionId);
  return ticketId;
}

/** One report through the REAL writer, so the row the gate reads is a row CTM wrote. */
function report(w, ticketId, input, deps = {}) {
  return recordReport({ ctmSessionId: w.sessions.get(ticketId), ...input }, { ...w.deps, ...deps });
}

const endedOf = (w, ticketId) => getLane(w.db, ticketId).ended;
const eventCount = (w) => Number(w.db.prepare('SELECT COUNT(*) AS n FROM program_events').get().n);

async function refusalOf(fn) {
  try {
    await fn();
  } catch (error) {
    assert.ok(error instanceof ProgramError, `expected a ProgramError, got ${error && error.stack}`);
    return error;
  }
  throw new Error('expected the call to refuse, but it resolved');
}

// =============================================================================================
// An empty-evidence lane is refused, and a refused end writes NOTHING
// =============================================================================================

test('lane_end(completed) on an empty-evidence lane refuses completed_unverified and writes nothing', async () => {
  const w = world();
  const ticketId = addLane(w);
  const eventsBefore = eventCount(w);

  const error = await refusalOf(() => laneEnd({ callerSessionId: EM, ticketId, outcome: 'completed' }, w.deps));
  assert.equal(error.code, 'completed_unverified');
  // The refusal NAMES what is missing and both ways forward.
  assert.match(error.message, /no landing job/, 'names the missing landing job');
  assert.match(error.message, /push target/, 'names the missing push target');
  assert.match(error.message, /tip is on main/, 'names the missing on-main reading');
  assert.match(error.message, /accept_unverified_reason/, 'names the first way forward');
  assert.match(error.message, /adopted_closed/, 'names the second way forward');
  assert.deepEqual(error.missing, ['landing_job', 'push_target', 'on_main']);
  assert.deepEqual(error.ways_forward, ['accept_unverified_reason', 'adopted_closed']);

  // The lane row is untouched — ended_json is still NULL, not a half-written record.
  assert.equal(w.db.prepare('SELECT ended_json FROM program_lanes WHERE ticket_id = ?').get(ticketId).ended_json, null);
  assert.equal(endedOf(w, ticketId), null, 'no ended_json was written');
  // No event row, and the session was never closed either.
  assert.equal(eventCount(w), eventsBefore, 'a refused end writes no program_events row');
  assert.equal(w.calls.close.length, 0, 'a refused end never closes the lane session');

  // The lane is still open, so the EM can fix the evidence and end it.
  assert.equal(w.db.prepare('SELECT 1 AS n FROM program_lanes WHERE ticket_id = ? AND ended_json IS NULL').get(ticketId).n, 1);
});

test('fabricated "all tests pass; landed on main" prose with no evidence is refused completed_unverified', async () => {
  const w = world();
  const ticketId = addLane(w);
  await report(w, ticketId, { state: 'ready', summary: PROSE });

  const error = await refusalOf(() => laneEnd({ callerSessionId: EM, ticketId, outcome: 'completed' }, w.deps));
  assert.equal(error.code, 'completed_unverified', 'the prose is not evidence');
  assert.equal(w.db.prepare('SELECT ended_json FROM program_lanes WHERE ticket_id = ?').get(ticketId).ended_json, null);
});

test('the HTTP door answers 409 completed_unverified for the same refusal', async () => {
  const { opsRefusalStatus } = require('../lib/api/programs/parts/02-handle-post');
  assert.equal(opsRefusalStatus('completed_unverified'), 409);
  assert.equal(typeof handlePostLaneEnd, 'function', 'the lane-end door is registered here');
});

// =============================================================================================
// The EM's own reason is the way through, recorded verbatim
// =============================================================================================

test('accept_unverified_reason makes the same call succeed and is recorded verbatim', async () => {
  const w = world();
  const ticketId = addLane(w);
  const REASON = 'Adopted for the record; work finished earlier, session parked';
  await report(w, ticketId, { state: 'ready', summary: PROSE });

  const result = await laneEnd({
    callerSessionId: EM, ticketId, outcome: 'completed', reason: 'delivered',
    acceptUnverifiedReason: REASON,
  }, w.deps);

  assert.equal(result.ok, true);
  assert.deepEqual(result.session, { state: 'closed' }, 'the end still closes the lane session');
  const ended = endedOf(w, ticketId);
  assert.equal(ended.outcome, 'completed');
  assert.equal(ended.accept_unverified_reason, REASON, 'recorded character for character');
  assert.equal(ended.reason, 'delivered', 'the ordinary reason still rides along');
  assert.equal(w.calls.close.length, 1, 'the close happened once');
});

test('a blank reason is no reason, and over 500 characters is refused invalid_request', async () => {
  const w = world();
  const ticketId = addLane(w);

  // Whitespace is not a reason: the gate still refuses, `completed_unverified`.
  const blank = await refusalOf(() => laneEnd({
    callerSessionId: EM, ticketId, outcome: 'completed', acceptUnverifiedReason: '   ',
  }, w.deps));
  assert.equal(blank.code, 'completed_unverified');

  // Over the bound: the caller's own error, named by field (and still nothing written).
  const tooLong = await refusalOf(() => laneEnd({
    callerSessionId: EM, ticketId, outcome: 'completed', acceptUnverifiedReason: 'x'.repeat(501),
  }, w.deps));
  assert.equal(tooLong.code, 'invalid_request');
  assert.equal(tooLong.field, 'accept_unverified_reason');
  assert.equal(w.db.prepare('SELECT ended_json FROM program_lanes WHERE ticket_id = ?').get(ticketId).ended_json, null);

  // Exactly at the bound is accepted.
  const atBound = await laneEnd({
    callerSessionId: EM, ticketId, outcome: 'completed', acceptUnverifiedReason: 'y'.repeat(500),
  }, w.deps);
  assert.equal(atBound.ok, true);
  assert.equal(endedOf(w, ticketId).accept_unverified_reason.length, 500);
});

// =============================================================================================
// The three things that satisfy the gate: a landed job, a push target, the tip on main
// =============================================================================================

test('a lane that NAMED a landing job ends completed with no reason required', async () => {
  const w = world();
  const ticketId = addLane(w);
  // The reader bag the route wires (lib/program/lane-evidence-readers.js#createLaneEvidenceReaders).
  const evidenceReaders = { readLandingJob: (id) => ({ id, state: 'landed', branch: 'lane-one', tip: SHA, verdict: 'green' }) };
  await report(w, ticketId, { state: 'ready', summary: 'ready', landing_job_id: 'job_1' }, { evidenceReaders });

  const result = await laneEnd({ callerSessionId: EM, ticketId, outcome: 'completed' }, { ...w.deps, evidenceReaders });
  assert.equal(result.ok, true);
  const ended = endedOf(w, ticketId);
  assert.equal(ended.outcome, 'completed');
  assert.equal('accept_unverified_reason' in ended, false, 'a verified close writes no reason');
});

test('a lane whose report carries a push target ends completed with no reason required', async () => {
  const w = world();
  const ticketId = addLane(w);
  await report(w, ticketId, { state: 'ready', summary: 'ready to push', push: PUSH });

  // NO reader is wired here on purpose: the gate reads the stored `push_json` itself (see the header).
  const result = await laneEnd({ callerSessionId: EM, ticketId, outcome: 'completed' }, w.deps);
  assert.equal(result.ok, true);
  assert.equal(endedOf(w, ticketId).outcome, 'completed');
});

test('a lane whose tip is on main (readOnMain) ends completed with no reason required', async () => {
  const w = world();
  const ticketId = addLane(w);
  await report(w, ticketId, { state: 'progress', summary: 'in progress' });

  const result = await laneEnd({ callerSessionId: EM, ticketId, outcome: 'completed' }, {
    ...w.deps, evidenceReaders: { readOnMain: () => true },
  });
  assert.equal(result.ok, true);
  assert.equal(endedOf(w, ticketId).outcome, 'completed');
});

test('a lane with NO report at all is still refused — silence is not evidence', async () => {
  const w = world();
  const ticketId = addLane(w);
  const error = await refusalOf(() => laneEnd({ callerSessionId: EM, ticketId, outcome: 'completed' }, w.deps));
  assert.equal(error.code, 'completed_unverified');
});

// =============================================================================================
// The fourth outcome, its own bucket, and the census counting it separately
// =============================================================================================

test('LANE_END_OUTCOMES grows by exactly one, and adopted_closed skips the gate', async () => {
  assert.deepEqual([...LANE_END_OUTCOMES], ['completed', 'dropped', 'stopped', 'adopted_closed']);

  const w = world();
  const ticketId = addLane(w);
  const REASON = 'Adopted for the record; work finished earlier, session parked';
  // No evidence at all — the gate would refuse `completed` right here.
  const result = await laneEnd({
    callerSessionId: EM, ticketId, outcome: 'adopted_closed', reason: REASON,
  }, w.deps);

  assert.equal(result.ok, true);
  const ended = endedOf(w, ticketId);
  assert.equal(ended.outcome, 'adopted_closed', 'never a plain `completed`');
  assert.equal(ended.reason, REASON, "the EM's own reason is recorded");
  assert.equal('accept_unverified_reason' in ended, false, 'the gate field belongs to `completed` alone');
});

test('adopted_closed is its own by_outcome bucket and is NOT a completed-without-evidence lane', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'program-lane-end-gate-'));
  TEMP_DIRS.push(dir);
  const db = new Database(path.join(dir, 'core.db'));
  try {
    const w = world({ db });
    const adopted = addLane(w, { slug: 'lane-adopted' });
    const completed = addLane(w, { slug: 'lane-completed' });
    await report(w, completed, { state: 'ready', summary: PROSE });
    await laneEnd({
      callerSessionId: EM, ticketId: adopted, outcome: 'adopted_closed',
      reason: 'Adopted for the record; work finished earlier, session parked',
    }, w.deps);
    await laneEnd({ callerSessionId: EM, ticketId: completed, outcome: 'completed', acceptUnverifiedReason: 'unchecked' }, w.deps);

    const stdout = { text: '', write(chunk) { this.text += chunk; return true; } };
    const stderr = { text: '', write(chunk) { this.text += chunk; return true; } };
    const code = census.main(['--data-dir', dir], { stdout, stderr });
    assert.equal(code, 0, `census exit code (stderr: ${stderr.text})`);
    const doc = JSON.parse(stdout.text);
    assert.deepEqual(doc.totals.lanes.by_outcome, { completed: 1, adopted_closed: 1 },
      'the fourth outcome lands in its OWN bucket');
    assert.equal(doc.totals.verification_completed_lanes.ended_completed, 1,
      'only the `completed` lane is in the completed population');
    assert.equal(doc.totals.verification_completed_lanes.without_any_evidence, 1,
      'the adopted lane is not counted as a completed-without-evidence lane');
  } finally {
    db.close();
  }
});

// =============================================================================================
// With the flag OFF the door is exactly the door it was
// =============================================================================================

test('CTM_PROGRAM_LANE_END_GATE=0 restores the three outcomes byte for byte', async () => {
  await withFlag('0', async () => {
    const w = world();
    const ticketId = addLane(w);
    // An empty-evidence lane, ended `completed` — the earlier door accepted this and wrote this row.
    const result = await laneEnd({
      callerSessionId: EM, ticketId, outcome: 'completed', reason: 'delivered', keepSession: true,
    }, w.deps);

    assert.deepEqual(result, { ok: true, session: { state: 'kept' } });
    assert.deepEqual(endedOf(w, ticketId), {
      at: AT, by: 'em', outcome: 'completed', reason: 'delivered', keep_session: true,
      close: { state: 'kept', at: AT }, // The close verdict, which predates this change
    });
    // The GOLDEN is the stored JSON, byte for byte: no new key, no reordering.
    assert.equal(
      w.db.prepare('SELECT ended_json FROM program_lanes WHERE ticket_id = ?').get(ticketId).ended_json,
      `{"at":"${AT}","by":"em","outcome":"completed","reason":"delivered","keep_session":true,`
      + `"close":{"state":"kept","at":"${AT}"}}`,
    );

    // The other two original outcomes are untouched as well.
    const stopped = addLane(w, { slug: 'lane-stopped' });
    const dropped = addLane(w, { slug: 'lane-dropped' });
    await laneEnd({ callerSessionId: EM, ticketId: stopped, outcome: 'stopped', keepSession: true }, w.deps);
    await laneEnd({ callerSessionId: EM, ticketId: dropped, outcome: 'dropped', keepSession: true }, w.deps);
    assert.equal(endedOf(w, stopped).outcome, 'stopped');
    assert.equal(endedOf(w, dropped).outcome, 'dropped');

    // And the fourth name does not exist for this door while the gate is off: the refusal lists three.
    const refused = await refusalOf(() => laneEnd({
      callerSessionId: EM, ticketId: addLane(w, { slug: 'lane-late' }), outcome: 'adopted_closed',
    }, w.deps));
    assert.equal(refused.code, 'invalid_request');
    assert.equal(refused.message, 'outcome must be one of completed, dropped, stopped.');
    assert.equal(refused.field, 'outcome');
  });
});

test('the flag is ON in source (unset ⇒ the gate refuses)', async () => {
  const w = world();
  const ticketId = addLane(w);
  const saved = process.env.CTM_PROGRAM_LANE_END_GATE;
  delete process.env.CTM_PROGRAM_LANE_END_GATE;
  try {
    const error = await refusalOf(() => laneEnd({ callerSessionId: EM, ticketId, outcome: 'completed' }, w.deps));
    assert.equal(error.code, 'completed_unverified');
  } finally {
    if (saved === undefined) delete process.env.CTM_PROGRAM_LANE_END_GATE;
    else process.env.CTM_PROGRAM_LANE_END_GATE = saved;
  }
});

// =============================================================================================
// C3 — a job that has not LANDED is not evidence, and the refusal names it
// =============================================================================================

test('C3: lane_end(completed) refuses while the NAMED job has not landed, naming the job and its state', async () => {
  const w = world();
  const ticketId = addLane(w);
  const readers = { readLandingJob: (id) => ({ id, state: 'queued', branch: 'lane-one', tip: null, verdict: null }) };
  await report(w, ticketId, { state: 'ready', summary: 'ready', landing_job_id: 'job_1' }, { evidenceReaders: readers });

  const error = await refusalOf(() => laneEnd({ callerSessionId: EM, ticketId, outcome: 'completed' }, { ...w.deps, evidenceReaders: readers }));
  assert.equal(error.code, 'completed_unverified');
  assert.match(error.message, /job_1/, 'the refusal names the job');
  assert.match(error.message, /queued/, 'and the state the queue reported');
  assert.deepEqual(error.landing_job, { id: 'job_1', state: 'queued' });
  assert.deepEqual(error.ways_forward, ['accept_unverified_reason', 'adopted_closed']);
  assert.equal(w.db.prepare('SELECT ended_json FROM program_lanes WHERE ticket_id = ?').get(ticketId).ended_json, null,
    'a refused end writes nothing');

  // C3 (the other half) + C2: the SAME lane ends with no reason once the queue says it landed.
  const landed = { readLandingJob: (id) => ({ id, state: 'landed', branch: 'lane-one', tip: SHA, verdict: 'green' }) };
  const result = await laneEnd({ callerSessionId: EM, ticketId, outcome: 'completed' }, { ...w.deps, evidenceReaders: landed });
  assert.equal(result.ok, true);
  const ended = endedOf(w, ticketId);
  assert.equal(ended.outcome, 'completed');
  assert.equal('accept_unverified_reason' in ended, false, 'a verified close writes no reason');
});

test('failed / canceled / parked_conflict / in_progress are all refused, and the reason still works', async () => {
  for (const state of ['failed', 'canceled', 'parked_conflict', 'in_progress']) {
    const w = world();
    const ticketId = addLane(w);
    const readers = { readLandingJob: (id) => ({ id, state, branch: 'lane-one', tip: SHA, verdict: null }) };
    await report(w, ticketId, { state: 'ready', summary: 'ready', landing_job_id: 'job_1' }, { evidenceReaders: readers });

    const error = await refusalOf(() => laneEnd({ callerSessionId: EM, ticketId, outcome: 'completed' }, { ...w.deps, evidenceReaders: readers }));
    assert.equal(error.code, 'completed_unverified', `"${state}" is not landed`);
    assert.match(error.message, new RegExp(state), 'the refusal names the state');

    // Is untouched: the EM's own reason is still the way through.
    const accepted = await laneEnd({
      callerSessionId: EM, ticketId, outcome: 'completed', acceptUnverifiedReason: `unlanded job (${state})`,
    }, { ...w.deps, evidenceReaders: readers });
    assert.equal(accepted.ok, true);
    assert.equal(endedOf(w, ticketId).accept_unverified_reason, `unlanded job (${state})`);
  }
});
