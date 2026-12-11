'use strict';

// @test-inputs: ../lib/program/lane-rebind.js ../lib/program/program-ops.js ../lib/program/store-read.js ../lib/program/staffing.js ../lib/program/lane-wake.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/db-domain-tables.js ../lib/api/programs/parts/02-handle-post.js ../../shared/storage/contract.js

// The EM's explicit lane rebind.
//
// A lane can end up with two sessions: the orphaned original TL and the session the lane is bound to.
// Adopting the orphan was refused `already_member`, so the EM had no door to choose which one
// keeps the lane. `memda_program_adopt` with a `ticket_id` is that door (lib/program/lane-rebind.js):
// one compare-and-swap on `program_lanes.ctm_session_id`, the kept session's membership, the previous
// holder's membership ENDED (row kept, ticket NULL), one `lane.message` to each side, nothing parked
// or killed.
//
// Tier: unit. In-memory SQLite through the real store + the real `adoptSession` door; no port, no
// child process, no process.env write.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { startProgram, adoptSession } = require('../lib/program/program-ops');
const { rebindLane } = require('../lib/program/lane-rebind');
const { getLane, getMember } = require('../lib/program/store-read');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

// A store, the raw handle, and the deps every op needs. `sessionExists` answers true for the fixture's
// two real sessions; a test narrows it to prove `session_not_found`.
function harness(extra = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  // Production creates the program tables at boot (migration v64); a bare :memory: handle needs the
  // ensure first because the ops READ membership before they write.
  store.ensureOnce(db);
  const deps = {
    db,
    mutate: store.mutate,
    // program_start reads the owner's staffing defaults (lib/program/staffing.js); the fixture wires the
    // same empty readers tests/program-ops.test.js uses.
    staffingDeps: { getSetting: () => null, listModelOptions: () => [] },
    now: () => new Date('2026-11-15T00:00:00.000Z'),
    sessionExists: (id) => id === 'sess-a' || id === 'sess-b',
    ...extra,
  };
  return { db, store, deps };
}

/** The fixture: EM E, lane T bound to B, A a ticketless TL of the same program. */
async function duplicateLaneFixture(extra = {}) {
  const { db, store, deps } = harness(extra);
  const started = await startProgram({ callerSessionId: 'sess-em', title: 'prog-rebind' }, deps);
  const programId = started.program_id;
  const lane = store.mutate('programLaneCreate', {
    programId, slug: 'lane-dup', title: 'lane-dup', laneClass: 'implementation',
    whySession: 'multi_wp', scopeMd: 's', sourceMd: '', repoRoot: '', ctmSessionId: 'sess-b',
    createdAt: '2026-11-15T00:00:00.000Z',
  });
  // B is the session the lane is bound to (it holds the ticket); A is the orphan — a ticketless TL of
  // the SAME program, which is exactly the membership that used to make an adopt `already_member`.
  store.mutate('programMemberUpsert', {
    ctmSessionId: 'sess-b', programId, role: 'tl', ticketId: lane.ticket_id, joinedAt: '2026-11-15T00:00:00.000Z',
  });
  store.mutate('programMemberUpsert', {
    ctmSessionId: 'sess-a', programId, role: 'tl', ticketId: null, joinedAt: '2026-11-15T00:00:00.000Z',
  });
  return { db, store, deps, programId, ticketId: lane.ticket_id };
}

function laneMessages(db) {
  return db.prepare("SELECT target_ctm_session_id, payload_json FROM program_events WHERE kind = 'lane.message' ORDER BY id ASC").all();
}

function tableCounts(db) {
  const n = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  return { lanes: n('program_lanes'), members: n('program_members'), events: n('program_events'), reports: n('program_reports') };
}

test('the EM rebinds a lane to the orphaned TL — binding, both memberships, two notices', async () => {
  const { db, deps, ticketId } = await duplicateLaneFixture();

  const result = await adoptSession({
    callerSessionId: 'sess-em', ticket_id: ticketId, ctm_session_id: 'sess-a', reason: 'keep the original',
  }, deps);

  // The response names both sides of the move.
  assert.deepEqual(result, {
    ok: true, ticket_id: ticketId, ctm_session_id: 'sess-a', previous_ctm_session_id: 'sess-b', rebound: true,
  });

  // The lane is now bound to A; A holds the ticket; B's row STAYS but its ticket is gone.
  assert.equal(getLane(db, ticketId).ctmSessionId, 'sess-a');
  assert.equal(getMember(db, 'sess-a').ticketId, ticketId);
  assert.equal(getMember(db, 'sess-b').ticketId, null);
  assert.equal(getMember(db, 'sess-b').programId, getMember(db, 'sess-a').programId, 'B is still a member of the program');

  // Exactly two notices, one to each side — and they say what changed.
  const events = laneMessages(db);
  assert.equal(events.length, 2, 'one lane.message to each session');
  const toB = events.find((event) => event.target_ctm_session_id === 'sess-b');
  const toA = events.find((event) => event.target_ctm_session_id === 'sess-a');
  assert.ok(toB && toA, 'one event per session');
  assert.match(JSON.parse(toB.payload_json).text, /was rebound by the EM to session sess-a: keep the original/);
  assert.match(JSON.parse(toB.payload_json).text, /no longer this lane's TL/);
  assert.match(JSON.parse(toA.payload_json).text, /made you the TL of lane lane-dup \(lane_[0-9a-f]+\): keep the original/);
  assert.match(JSON.parse(toA.payload_json).text, /memda_program_report works for you again/);
  // The EM is recorded as the sender on both.
  assert.equal(JSON.parse(toB.payload_json).from, 'sess-em');
  assert.equal(JSON.parse(toA.payload_json).from, 'sess-em');
});

test('the target title (when a reader is wired) is what the losing session is told', async () => {
  const { deps, ticketId } = await duplicateLaneFixture({ getTitle: (id) => (id === 'sess-a' ? 'the original TL' : '') });
  const result = await adoptSession({ callerSessionId: 'sess-em', ticket_id: ticketId, ctm_session_id: 'sess-a', reason: 'keep the original' }, deps);
  assert.equal(result.rebound, true);
  const toB = laneMessages(deps.db).find((event) => event.target_ctm_session_id === 'sess-b');
  assert.match(JSON.parse(toB.payload_json).text, /rebound by the EM to session the original TL:/);
});

test('a mismatched expected_ctm_session_id is binding_changed, and NOTHING is written', async () => {
  const { db, deps, ticketId } = await duplicateLaneFixture();
  const before = tableCounts(db);

  await assert.rejects(
    () => adoptSession({
      callerSessionId: 'sess-em', ticket_id: ticketId, ctm_session_id: 'sess-a',
      reason: 'keep the original', expected_ctm_session_id: 'someone-else',
    }, deps),
    (error) => error.code === 'binding_changed',
  );

  assert.deepEqual(tableCounts(db), before, 'no lane, member, event or report row moved');
  assert.equal(getLane(db, ticketId).ctmSessionId, 'sess-b', 'the binding is untouched');
  assert.equal(getMember(db, 'sess-a').ticketId, null, 'and the target was never given the ticket');
});

test('a MATCHING expected_ctm_session_id rebinds (the compare-and-swap the EM asked for)', async () => {
  const { db, deps, ticketId } = await duplicateLaneFixture();
  const result = await adoptSession({
    callerSessionId: 'sess-em', ticket_id: ticketId, ctm_session_id: 'sess-a',
    reason: 'keep the original', expected_ctm_session_id: 'sess-b',
  }, deps);
  assert.equal(result.rebound, true);
  assert.equal(getLane(db, ticketId).ctmSessionId, 'sess-a');
});

test('refusals — not_em, lane_unknown, lane_ended, lane_remote, already_bound, session_not_found, invalid_request', async () => {
  // not_em: a caller with no EM membership at all, and another program's EM.
  {
    const { deps, programId, ticketId } = await duplicateLaneFixture();
    await assert.rejects(
      () => adoptSession({ callerSessionId: 'sess-nobody', ticket_id: ticketId, ctm_session_id: 'sess-a', reason: 'keep it' }, deps),
      (error) => error.code === 'not_em',
    );
    const other = await startProgram({ callerSessionId: 'sess-em2', title: 'prog-other' }, deps);
    assert.notEqual(other.program_id, programId);
    await assert.rejects(
      () => adoptSession({ callerSessionId: 'sess-em2', program_id: other.program_id, ticket_id: ticketId, ctm_session_id: 'sess-a', reason: 'keep it' }, deps),
      // `program_id` names a program the caller IS em of, but the LANE belongs elsewhere -> the lane's
      // own EM check refuses.
      (error) => error.code === 'not_em',
    );
    assert.equal(getLane(deps.db, ticketId).ctmSessionId, 'sess-b', 'nothing moved');
  }

  // lane_unknown.
  {
    const { deps } = await duplicateLaneFixture();
    await assert.rejects(
      () => adoptSession({ callerSessionId: 'sess-em', ticket_id: 'lane_nope', ctm_session_id: 'sess-a', reason: 'keep it' }, deps),
      (error) => error.code === 'lane_unknown',
    );
  }

  // lane_ended.
  {
    const { store, deps, ticketId } = await duplicateLaneFixture();
    store.mutate('programLaneUpdate', { ticketId, endedJson: JSON.stringify({ at: 'now', by: 'em', outcome: 'completed', reason: 'done' }), updatedAt: 'now' });
    await assert.rejects(
      () => adoptSession({ callerSessionId: 'sess-em', ticket_id: ticketId, ctm_session_id: 'sess-a', reason: 'keep it' }, deps),
      (error) => error.code === 'lane_ended',
    );
  }

  // lane_remote — a lane whose session lives on another box cannot be rebound from here.
  {
    const { store, deps, programId } = await duplicateLaneFixture();
    const remote = store.mutate('programLaneCreate', {
      programId, slug: 'lane-remote', title: 'lane-remote', laneClass: 'implementation', whySession: 'multi_wp',
      scopeMd: '', sourceMd: '', repoRoot: '', ctmSessionId: 'sess-b', machineId: 'box-other', createdAt: '2026-11-15T00:00:00.000Z',
    });
    await assert.rejects(
      () => adoptSession({ callerSessionId: 'sess-em', ticket_id: remote.ticket_id, ctm_session_id: 'sess-a', reason: 'keep it' }, deps),
      (error) => error.code === 'lane_remote',
    );
  }

  // already_bound — the lane already belongs to this session.
  {
    const { deps, ticketId } = await duplicateLaneFixture();
    await assert.rejects(
      () => adoptSession({ callerSessionId: 'sess-em', ticket_id: ticketId, ctm_session_id: 'sess-b', reason: 'keep it' }, deps),
      (error) => error.code === 'already_bound',
    );
  }

  // session_not_found — a target this CTM does not hold.
  {
    const { db, deps, ticketId } = await duplicateLaneFixture();
    await assert.rejects(
      () => adoptSession({ callerSessionId: 'sess-em', ticket_id: ticketId, ctm_session_id: 'sess-ghost', reason: 'keep it' }, deps),
      (error) => error.code === 'session_not_found',
    );
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM program_events').get().n, 0, 'no notice was queued');
  }

  // invalid_request — reason missing, or shorter than 3 characters.
  {
    const { deps, ticketId } = await duplicateLaneFixture();
    for (const reason of [undefined, '', ' a ', 'x']) {
      await assert.rejects(
        () => adoptSession({ callerSessionId: 'sess-em', ticket_id: ticketId, ctm_session_id: 'sess-a', reason }, deps),
        (error) => {
          assert.equal(error.code, 'invalid_request');
          assert.equal(error.field, 'reason');
          return true;
        },
      );
    }
  }
});

test('refusals — the target membership rule (already_member for a real membership)', async () => {
  // A member of ANOTHER program.
  {
    const { deps, ticketId } = await duplicateLaneFixture();
    await startProgram({ callerSessionId: 'sess-em2', title: 'prog-other', adopt_session_ids: ['sess-a'] }, deps);
    await assert.rejects(
      () => adoptSession({ callerSessionId: 'sess-em', ticket_id: ticketId, ctm_session_id: 'sess-a', reason: 'keep it' }, deps),
      (error) => error.code === 'already_member',
    );
  }

  // A TL of THIS program that already holds a DIFFERENT lane.
  {
    const { store, deps, programId, ticketId } = await duplicateLaneFixture();
    const other = store.mutate('programLaneCreate', {
      programId, slug: 'lane-other', title: 'lane-other', laneClass: 'implementation', whySession: 'multi_wp',
      scopeMd: '', sourceMd: '', repoRoot: '', ctmSessionId: 'sess-other', createdAt: '2026-11-15T00:00:00.000Z',
    });
    store.mutate('programMemberUpsert', { ctmSessionId: 'sess-a', programId, role: 'tl', ticketId: other.ticket_id, joinedAt: '2026-11-15T00:00:00.000Z' });
    await assert.rejects(
      () => adoptSession({ callerSessionId: 'sess-em', ticket_id: ticketId, ctm_session_id: 'sess-a', reason: 'keep it' }, deps),
      (error) => error.code === 'already_member',
    );
  }

  // An EM of this program is never a rebind target either (role is not 'tl').
  {
    const { deps, ticketId } = await duplicateLaneFixture({ sessionExists: (id) => ['sess-a', 'sess-b', 'sess-em'].includes(id) });
    await assert.rejects(
      () => adoptSession({ callerSessionId: 'sess-em', ticket_id: ticketId, ctm_session_id: 'sess-em', reason: 'keep it' }, deps),
      (error) => error.code === 'already_member',
    );
  }
});

test('rebindLane: the module door refuses before any write, and reports previous_ctm_session_id', async () => {
  const { db, store, deps, programId, ticketId } = await duplicateLaneFixture();
  const events = { sent: [] };
  const moduleDeps = {
    db,
    mutate: store.mutate,
    now: () => new Date('2026-11-15T00:00:00.000Z'),
    sessionExists: (id) => id === 'sess-a',
    enqueueLaneMessage: async (opts) => { events.sent.push(opts); },
  };
  // No caller id at all -> not_em (never a fabricated identity).
  await assert.rejects(() => rebindLane({ ticketId, ctmSessionId: 'sess-a', reason: 'keep it' }, moduleDeps),
    (error) => error.code === 'not_em');

  const result = await rebindLane({ callerSessionId: 'sess-em', ticketId, ctmSessionId: 'sess-a', reason: 'keep the original' }, moduleDeps);
  assert.equal(result.previous_ctm_session_id, 'sess-b');
  assert.equal(result.rebound, true);
  assert.equal(events.sent.length, 2, 'the two notices went through the injected sender');
  assert.deepEqual(events.sent.map((opts) => opts.target).sort(), ['sess-a', 'sess-b']);
  assert.equal(getMember(db, 'sess-a').ticketId, ticketId);
  assert.equal(getMember(db, 'sess-b').ticketId, null);
  // The program's EM is the sender on both notices (the caller's own identity).
  assert.deepEqual([...new Set(events.sent.map((opts) => opts.from))], ['sess-em']);
  assert.deepEqual([...new Set(events.sent.map((opts) => opts.programId))], [programId]);
});

test('the adopt refusal map answers 409 for the binding codes', () => {
  // The module refusals above are the contract; this pins the HTTP status the route gives each of them.
  const { opsRefusalStatus } = require('../lib/api/programs/parts/02-handle-post.js');
  assert.equal(opsRefusalStatus('already_bound'), 409);
  assert.equal(opsRefusalStatus('binding_changed'), 409);
  // The two the same line already carried (`lane_session_bound`, `lane_remote`) still answer.
  assert.equal(opsRefusalStatus('lane_session_bound'), 409);
  assert.equal(opsRefusalStatus('lane_remote'), 409);
  // A code nobody mapped is still a server fault, never a silent 4xx.
  assert.equal(opsRefusalStatus('not_a_code'), 500);
});

test('rebindLane: a target that is already a ticketless TL of this program is admitted (the orphan case)', async () => {
  const { db, store, ticketId } = await duplicateLaneFixture();
  // A is already `tl` + ticketless (see the fixture) — the rebind must be allowed, not `already_member`.
  const result = await rebindLane({ callerSessionId: 'sess-em', ticketId, ctmSessionId: 'sess-a', reason: 'keep the original' }, {
    db, mutate: store.mutate, now: () => new Date('2026-11-15T00:00:00.000Z'),
    sessionExists: () => true, enqueueLaneMessage: async () => {},
  });
  assert.equal(result.ok, true);
  assert.equal(getMember(db, 'sess-a').ticketId, ticketId);
});
