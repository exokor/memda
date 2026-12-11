'use strict';

// @test-inputs: ../lib/program/followups.js ../lib/program/followups-flag.js ../lib/program/program-ops.js ../lib/program/lane-create.js ../lib/program/lane-create-args.js ../lib/program/lane-end-gate-flag.js ../lib/program/lane-evidence.js ../lib/storage/program-store.js ../lib/storage/program-followup-store.js ../lib/program/store-read.js ../lib/api/programs/parts/02-handle-post.js

// THE NEXT-STEP GATE — a DESIGN lane closed `completed`/`adopted_closed` must name its next step (which
// files a follow-up the program keeps until a successor lane fulfils it) or say in words why it has
// none. `lane_create` carries `follows_up` to move that follow-up to `started` with the new ticket.
//
// The six acceptance criteria each get their own block below, plus the value-level bounds of the two
// fields (kind/text/needs_owner, waiver 10..300) and the pure helper itself. Everything is driven over
// an IN-MEMORY better-sqlite3 handle through the REAL store (lib/storage/program-store.js) and the REAL
// follow-up store (lib/storage/program-followup-store.js), so a refusal that writes nothing is proven
// by the absence of a row, not by a mock that never ran (nothing is written in the tree, no port,
// no child process). The flag is set inside a test body and restored in `finally`, never at
// module level.

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { getLane } = require('../lib/program/store-read');
const { laneEnd } = require('../lib/program/program-ops');
const { createLane } = require('../lib/program/lane-create');
const { ProgramError } = require('../lib/program/staffing');
const {
  createFollowups, validateLaneEndNextStep, NEXT_STEP_REQUIRED_MESSAGE,
} = require('../lib/program/followups');

const AT = '2026-12-05T10:00:00.000Z';
const EM = 'sess-em';
const SHA = 'ca3ad991f56ba65ff9f03b02f7a354e8bca5fae2';

const OPEN_DBS = [];
after(() => {
  for (const db of OPEN_DBS) db.close();
});

/**
 * The flag is set for ONE body and restored, never at module level. AWAITED (`await fn()`),
 * not `return fn()`: an async body would otherwise resume after its first `await` with the value already
 * restored — the flag would be ON past the first read.
 */
async function withFlag(value, fn) {
  const saved = process.env.CTM_PROGRAM_FOLLOWUPS;
  process.env.CTM_PROGRAM_FOLLOWUPS = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_PROGRAM_FOLLOWUPS;
    else process.env.CTM_PROGRAM_FOLLOWUPS = saved;
  }
}

/** The evidence reader bag that satisfies the lane-end gate (`tip is on main`), so a `completed`
 *  end reaches the NEXT-STEP gate instead of stopping at `completed_unverified` first. */
const ON_MAIN = { evidenceReaders: { readOnMain: () => true } };

/** One program, its EM and one lane — the smallest world this WP needs. */
function world() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const mutate = (op, args) => store.mutate(op, args);
  const programId = store.mutate('programCreate', {
    slug: 'prog-next-step', title: 'Program Next Step', emCtmSessionId: EM, charterJson: '{}', createdAt: AT,
  }).id;
  store.mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: AT });
  const calls = { close: [] };
  const deps = {
    db,
    mutate,
    now: () => new Date(AT),
    closeLaneRuntime: async (id, opts) => { calls.close.push([id, opts]); return { state: 'closed' }; },
  };
  // A reader over the SAME store, so a follow-up this WP files is read the way production reads it.
  const followups = createFollowups({ store: mutate });
  return { db, store, mutate, deps, calls, programId, sessions: new Map(), followups };
}

function addLane(w, { slug = 'lane-one', laneClass = 'implementation' } = {}) {
  const ctmSessionId = `sess-tl-${slug}`;
  const ticketId = w.store.mutate('programLaneCreate', {
    programId: w.programId, slug, title: `prog-next-step/${slug}`, laneClass, whySession: 'multi_wp',
    scopeMd: 's', sourceMd: 'src', repoRoot: '/repo', ctmSessionId, createdAt: AT, harness: 'claude-code',
    modelChoice: { model: 'opus-4-5', effort: 'high' },
  }).ticket_id;
  w.store.mutate('programMemberUpsert', { ctmSessionId, programId: w.programId, role: 'tl', ticketId, joinedAt: AT });
  w.sessions.set(ticketId, ctmSessionId);
  return ticketId;
}

const endedOf = (w, ticketId) => getLane(w.db, ticketId).ended;
const laneCount = (w) => Number(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n);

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
// The pure gate — value-level bounds, with no store at all
// =============================================================================================

test('validateLaneEndNextStep: the gate, both-fields refusal and the value bounds (pure)', async () => {
  await withFlag('1', () => {
    const design = { laneClass: 'design' };
    // Neither field on a design lane closed completed/adopted_closed ⇒ next_step_required.
    for (const outcome of ['completed', 'adopted_closed']) {
      const gate = validateLaneEndNextStep(design, { outcome });
      assert.equal(gate.ok, false);
      assert.equal(gate.code, 'next_step_required');
      assert.equal(gate.message, NEXT_STEP_REQUIRED_MESSAGE, 'the sentence, verbatim');
    }
    // Both ⇒ invalid_request naming the field.
    const both = validateLaneEndNextStep(design, {
      outcome: 'completed', nextStep: { kind: 'push', text: 'push it to main' }, nextStepWaiver: 'no successor is needed',
    });
    assert.equal(both.ok, false);
    assert.equal(both.code, 'invalid_request');
    assert.equal(both.field, 'next_step');

    // A malformed next_step is invalid_request, field by field.
    assert.equal(validateLaneEndNextStep(design, { outcome: 'completed', nextStep: { kind: 'nope', text: 'x'.repeat(20) } }).field, 'next_step.kind');
    assert.equal(validateLaneEndNextStep(design, { outcome: 'completed', nextStep: { kind: 'push', text: 'short' } }).field, 'next_step.text');
    assert.equal(validateLaneEndNextStep(design, { outcome: 'completed', nextStep: { kind: 'push', text: 'y'.repeat(501) } }).field, 'next_step.text');
    assert.equal(validateLaneEndNextStep(design, { outcome: 'completed', nextStep: { kind: 'push', text: 'z'.repeat(20), needs_owner: 'yes' } }).field, 'next_step.needs_owner');
    // At the text bounds is accepted.
    assert.equal(validateLaneEndNextStep(design, { outcome: 'completed', nextStep: { kind: 'push', text: 'y'.repeat(500) } }).ok, true);

    // The waiver's 10..300 bound (after trim).
    assert.equal(validateLaneEndNextStep(design, { outcome: 'completed', nextStepWaiver: 'too short' }).field, 'next_step_waiver');
    assert.equal(validateLaneEndNextStep(design, { outcome: 'completed', nextStepWaiver: 'w'.repeat(301) }).field, 'next_step_waiver');
    assert.equal(validateLaneEndNextStep(design, { outcome: 'completed', nextStepWaiver: 'w'.repeat(10) }).ok, true);

    // An implementation lane needs neither; either field is still validated the same way.
    assert.equal(validateLaneEndNextStep({ laneClass: 'implementation' }, { outcome: 'completed' }).ok, true);
    assert.equal(validateLaneEndNextStep({ laneClass: 'implementation' }, { outcome: 'completed', nextStepWaiver: 'nope' }).field, 'next_step_waiver');
    // A design lane closed `dropped`/`stopped` needs neither.
    assert.equal(validateLaneEndNextStep(design, { outcome: 'dropped' }).ok, true);
    assert.equal(validateLaneEndNextStep(design, { outcome: 'stopped' }).ok, true);
  });

  // With the flag off the whole rule is skipped — even a design lane closed completed.
  await withFlag('0', () => {
    assert.deepEqual(validateLaneEndNextStep({ laneClass: 'design' }, { outcome: 'completed' }), { ok: true });
  });
});

// =============================================================================================
// The refusal, and that it writes nothing
// =============================================================================================

test('a design lane closed completed with neither field is refused next_step_required, and stays live', async () => {
  const w = world();
  const ticketId = addLane(w, { laneClass: 'design' });
  const expired = 'the design is adopted; no successor is owed';

  // `completed` with evidence (so the NEXT-STEP gate is the one that refuses), and `adopted_closed`
  // which skips the evidence gate entirely — both refuse the same way.
  const error = await refusalOf(() => laneEnd({
    callerSessionId: EM, ticketId, outcome: 'completed', acceptUnverifiedReason: 'adopted for the record',
  }, { ...w.deps, ...ON_MAIN }));
  assert.equal(error.code, 'next_step_required');
  assert.equal(error.message, NEXT_STEP_REQUIRED_MESSAGE);
  assert.equal(w.db.prepare('SELECT ended_json FROM program_lanes WHERE ticket_id = ?').get(ticketId).ended_json, null,
    'the lane is still live (ended_json is NULL)');
  assert.equal(w.calls.close.length, 0, 'a refused end never closes the lane session');

  const adopted = await refusalOf(() => laneEnd({ callerSessionId: EM, ticketId, outcome: 'adopted_closed', reason: expired }, w.deps));
  assert.equal(adopted.code, 'next_step_required');

  // Passing BOTH is its own refusal (invalid_request), still writing nothing.
  const both = await refusalOf(() => laneEnd({
    callerSessionId: EM, ticketId, outcome: 'completed', acceptUnverifiedReason: 'adopted for the record',
    nextStep: { kind: 'push', text: 'push the branch to main' }, nextStepWaiver: 'no successor is needed',
  }, { ...w.deps, ...ON_MAIN }));
  assert.equal(both.code, 'invalid_request');
  assert.equal(both.field, 'next_step');
  assert.equal(w.db.prepare('SELECT ended_json FROM program_lanes WHERE ticket_id = ?').get(ticketId).ended_json, null);
});

// =============================================================================================
// With next_step: the lane ends and one open follow-up is filed on it
// =============================================================================================

test('next_step ends the lane and files exactly one open follow-up linked to it', async () => {
  const w = world();
  const ticketId = addLane(w, { laneClass: 'design' });
  const NEXT = { kind: 'push', text: 'push the design branch and open the pull request' };

  const result = await laneEnd({
    callerSessionId: EM, ticketId, outcome: 'completed', acceptUnverifiedReason: 'adopted for the record', nextStep: NEXT,
  }, { ...w.deps, ...ON_MAIN });
  assert.equal(result.ok, true);

  const ended = endedOf(w, ticketId);
  assert.equal(ended.outcome, 'completed');
  assert.ok(ended.next_step && ended.next_step.followup_id, 'the ended record carries the filed follow-up id');
  assert.match(ended.next_step.followup_id, /^fu_[0-9a-f]{16}$/);

  const open = await w.followups.list({ programId: w.programId });
  assert.equal(open.length, 1, 'exactly one open follow-up');
  assert.equal(open[0].id, ended.next_step.followup_id, 'the id on the ended record is the row that was filed');
  assert.equal(open[0].source_kind, 'lane_end');
  assert.equal(open[0].source_ticket_id, ticketId, 'the follow-up names the lane it came from');
  assert.equal(open[0].kind, 'push');
  assert.equal(open[0].text, NEXT.text);
  assert.equal(open[0].state, 'open');
  assert.equal(open[0].needs_owner, 1, 'push is an owner-blocked kind');
});

// =============================================================================================
// A waiver is recorded, and files nothing
// =============================================================================================

test('a waiver is stored verbatim and creates no follow-up', async () => {
  const w = world();
  const ticketId = addLane(w, { laneClass: 'design' });
  const WAIVER = 'no successor is owed; this lane closed the design work';

  const result = await laneEnd({
    callerSessionId: EM, ticketId, outcome: 'completed', acceptUnverifiedReason: 'adopted for the record', nextStepWaiver: `  ${WAIVER}  `,
  }, { ...w.deps, ...ON_MAIN });
  assert.equal(result.ok, true);

  const ended = endedOf(w, ticketId);
  assert.equal(ended.next_step_waiver, WAIVER, 'recorded trimmed, character for character');
  assert.equal('next_step' in ended, false, 'a waiver files no follow-up');
  assert.equal((await w.followups.list({ programId: w.programId })).length, 0, 'the program has no follow-up');
});

// =============================================================================================
// An implementation lane needs neither field
// =============================================================================================

test('an implementation lane ends completed with neither field, byte-identical to before', async () => {
  const w = world();
  const ticketId = addLane(w, { laneClass: 'implementation' });

  const result = await laneEnd({ callerSessionId: EM, ticketId, outcome: 'completed' }, { ...w.deps, ...ON_MAIN });
  assert.equal(result.ok, true);
  const ended = endedOf(w, ticketId);
  assert.equal('next_step' in ended, false);
  assert.equal('next_step_waiver' in ended, false);
  assert.equal((await w.followups.list({ programId: w.programId })).length, 0);
});

// =============================================================================================
// With the flag OFF the door is exactly the door it was
// =============================================================================================

test('CTM_PROGRAM_FOLLOWUPS=0 removes the refusal on a design lane', async () => {
  await withFlag('0', async () => {
    const w = world();
    const ticketId = addLane(w, { laneClass: 'design' });
    const result = await laneEnd({ callerSessionId: EM, ticketId, outcome: 'completed', reason: 'delivered' }, { ...w.deps, ...ON_MAIN });
    assert.equal(result.ok, true);
    const ended = endedOf(w, ticketId);
    assert.equal(ended.outcome, 'completed');
    assert.equal('next_step' in ended, false);
    assert.equal((await w.followups.list({ programId: w.programId })).length, 0);
  });
});

test('the flag is ON in source (unset ⇒ the gate refuses)', async () => {
  const saved = process.env.CTM_PROGRAM_FOLLOWUPS;
  delete process.env.CTM_PROGRAM_FOLLOWUPS;
  try {
    const w = world();
    const ticketId = addLane(w, { laneClass: 'design' });
    const error = await refusalOf(() => laneEnd({ callerSessionId: EM, ticketId, outcome: 'completed' }, { ...w.deps, ...ON_MAIN }));
    assert.equal(error.code, 'next_step_required');
  } finally {
    if (saved === undefined) delete process.env.CTM_PROGRAM_FOLLOWUPS;
    else process.env.CTM_PROGRAM_FOLLOWUPS = saved;
  }
});

// =============================================================================================
// lane_create follows_up moves the follow-up to started, and an unknown id is refused
// =============================================================================================

const LANE_SESSION = 'sess-lane-new';
const STAFFING = Object.freeze({
  v: 1,
  em: {},
  tl: { 'claude-code': { model: 'claude-opus-4-5', effort: 'high' } },
  placement: { prefer_not: [] },
  set_by: [],
});

/** The create DOOR over the same store: a program, its EM, one machine, launch spied, workspace
 *  classified by a stub (a `folder` lane writes nothing — lib/program/lane-workspace.js). */
function door() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const programId = store.mutate('programCreate', {
    slug: 'prog-door-next-step', title: 'Program Door Next Step', emCtmSessionId: EM, charterJson: '{}', createdAt: AT,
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
    classifyLaneWorkspace: async () => ({ kind: 'folder', path: '/tmp/ctm-lane-next-step-door' }),
    now: () => new Date(AT),
  };
  const followups = createFollowups({ store: deps.mutate });
  return { db, store, programId, launched, deps, followups };
}

const CREATE_BASE = (programId, slug) => ({
  program_id: programId, caller_session_id: EM, slug, lane_class: 'implementation',
  why_session: 'multi_wp', scope_md: 'land the piece', source_md: 'source bytes', repo_root: '/repo',
});

test('follows_up moves an open follow-up to started with the new ticket', async () => {
  const d = door();
  const filed = await d.followups.add({
    programId: d.programId, sourceKind: 'em', kind: 'implement', text: 'start the successor lane now',
  });
  assert.equal(filed.ok, true);

  const created = await createLane({ ...CREATE_BASE(d.programId, 'lane-alpha'), follows_up: filed.id }, d.deps);
  assert.ok(created.ticket_id, 'the lane was created');

  const row = await d.followups.get({ id: filed.id });
  assert.equal(row.state, 'started', 'the follow-up it fulfils moved to started');
  assert.equal(row.successor_ticket_id, created.ticket_id, 'and names the new lane ticket');
  assert.equal(row.settled_by, 'em');
});

test('an unknown follows_up is refused followup_unknown BEFORE any lane row exists', async () => {
  const d = door();
  const before = laneCount(d);
  const error = await refusalOf(() => createLane({
    ...CREATE_BASE(d.programId, 'lane-beta'), follows_up: 'fu_0000000000000000',
  }, d.deps));
  assert.equal(error.code, 'followup_unknown');
  assert.equal(error.field, 'follows_up');
  assert.equal(laneCount(d), before, 'nothing was created');
  assert.equal(d.launched.length, 0, 'nothing was launched');
});

test('a follow-up that already left open is refused followup_not_open', async () => {
  const d = door();
  const filed = await d.followups.add({
    programId: d.programId, sourceKind: 'em', kind: 'implement', text: 'start the successor lane now',
  });
  await d.followups.settle({ programId: d.programId, id: filed.id, state: 'waived', note: 'not needed after all' });

  const before = laneCount(d);
  const error = await refusalOf(() => createLane({
    ...CREATE_BASE(d.programId, 'lane-gamma'), follows_up: filed.id,
  }, d.deps));
  assert.equal(error.code, 'followup_not_open');
  assert.equal(error.field, 'follows_up');
  assert.equal(laneCount(d), before, 'a non-open follow-up creates nothing');
});
