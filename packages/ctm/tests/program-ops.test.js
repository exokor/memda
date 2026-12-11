'use strict';

// @test-inputs: ../lib/program/program-ops.js ../lib/program/lane-decision-doors.js ../lib/program/staffing.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/db-domain-tables.js ../lib/api/programs.js ../lib/api/programs/ ../../shared/storage/contract.js ../lib/**/*.js

// The four Memda-facing program doors — program_start, program_lane_message, program_lane_end,
// program_adopt — driven through their real entry points against an in-memory SQLite handle.
//
// Tier: unit. No port, no child process, no process.env write. The rename op (tier-1 title) is
// injected as a spy, so this file proves program_start calls the EXISTING rename op rather than
// opening a second title writer.

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { startProgram, laneMessage, laneResume, laneEnd, adoptSession, laneModel, releaseLane, sessionExistsIn } = require('../lib/program/program-ops');
const { escalationTrigger, escalateAtBoundary, applyReportBoundary } = require('../lib/program/escalation');
const { recordReport } = require('../lib/program/report');
const { getMember, getLane, listLanes, getProgram, programLabel, getProgramLabel } = require('../lib/program/store-read');
// The tree's own layout, never re-spelled (tools/lib-repo-layout.js#projectDirs): the oss export
// renames this package's directory, so a literal directory name is stale there.
const CTM_DIR = require('../../../tools/lib-repo-layout').projectDirs().ctm;

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

// This file tests the close mechanics, not the evidence gate.
let savedLaneEndGate;
test.before(() => {
  savedLaneEndGate = process.env.CTM_PROGRAM_LANE_END_GATE;
  process.env.CTM_PROGRAM_LANE_END_GATE = '0';
});
test.after(() => {
  if (savedLaneEndGate === undefined) delete process.env.CTM_PROGRAM_LANE_END_GATE;
  else process.env.CTM_PROGRAM_LANE_END_GATE = savedLaneEndGate;
});

function openStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  // Production creates the program tables at boot (migration v64); a bare :memory: handle needs the
  // ensure first because the ops READ membership before they write.
  store.ensureOnce(db);
  return { db, store };
}

// A store, the raw handle, and the deps bundle every op needs. `opened` lets a test hand in its own
// already-opened {db, store} — the promise-store regression below wraps that same store.
function harness(extra = {}, opened = null) {
  const { db, store } = opened || openStore();
  const calls = { renamed: [] };
  const deps = {
    db,
    mutate: store.mutate,
    staffingDeps: { getSetting: () => null, listModelOptions: () => [] },
    now: () => new Date('2026-11-06T00:00:00.000Z'),
    renameSession: async (args) => { calls.renamed.push(args); return { renamed: true }; },
    ...extra,
  };
  return { db, store, deps, calls };
}

test('program_start makes the caller the EM and the second start by the same caller is already_member', async () => {
  const { db, deps, calls } = harness();
  const result = await startProgram({ callerSessionId: 'sess-em', title: 'prog-one', goal_md: 'ship it' }, deps);

  assert.equal(result.em_ctm_session_id, 'sess-em');
  assert.ok(result.program_id, 'a program id comes back');
  const member = getMember(db, 'sess-em');
  assert.equal(member.role, 'em');
  assert.equal(member.programId, result.program_id);
  const program = getProgram(db, result.program_id);
  // The program's name is its LABEL — here its own start-time title, because this
  // database has no ctm_sessions row for the EM.
  assert.equal(program.label, 'prog-one');
  assert.equal(program.title, 'prog-one');
  assert.deepEqual(program.charter.goal_md, 'ship it');

  // The program name rides the EXISTING rename op, never a second writer — and it carries
  // `source:'program'`, so the op writes rank 40 with `user_renamed = 0`.
  assert.deepEqual(calls.renamed, [{ sessionId: 'sess-em', title: 'prog-one', source: 'program' }]);
  assert.equal(result.title_set, true);

  await assert.rejects(
    () => startProgram({ callerSessionId: 'sess-em', slug: 'prog-two' }, deps),
    (error) => error.code === 'already_member',
  );
});

test('program_start reports the unset role/harness pairs and the staffing snapshot', async () => {
  const { deps } = harness();
  const result = await startProgram({ callerSessionId: 'sess-em', slug: 'prog-one' }, deps);
  assert.deepEqual(result.unset, [
    { role: 'em', harness: 'claude-code' },
    { role: 'em', harness: 'codex-cli' },
    { role: 'tl', harness: 'claude-code' },
    { role: 'tl', harness: 'codex-cli' },
  ]);
  assert.deepEqual(result.staffing, { em: {}, tl: {} });
});

test('program_start refuses a caller with no identity', async () => {
  const { deps } = harness();
  await assert.rejects(
    () => startProgram({ slug: 'prog-one' }, deps),
    (error) => error.code === 'caller_unresolved',
  );
});

//
// `program_start` REPORTS what the caller is running against the staffed EM model, and never parks,
// switches, relaunches or pins the caller. The two
// rows it reads are `ctm_sessions.provider` (the harness) and `startup_tasks.model_id` (the model the
// session is running) — the same two tables the create path writes.

/** The two core tables program_start's em_model read touches (a bare program store has neither). */
function withEmModelRows(db, { ctmSessionId = 'sess-em', provider = null, modelId = null } = {}) {
  db.exec('CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY, title TEXT, provider TEXT)');
  db.exec('CREATE TABLE IF NOT EXISTS startup_tasks (ctm_session_id TEXT, model_id TEXT)');
  if (provider !== null) db.prepare('INSERT INTO ctm_sessions (id, title, provider) VALUES (?, ?, ?)').run(ctmSessionId, '', provider);
  if (modelId !== null) db.prepare('INSERT INTO startup_tasks (ctm_session_id, model_id) VALUES (?, ?)').run(ctmSessionId, modelId);
  return db;
}

/** A `staffing_defaults` row with (or without) one EM/claude-code entry, ready for `getSetting`. */
function staffingRow(model) {
  return { v: 1, em: model ? { 'claude-code': { model, effort: null } } : {}, tl: {}, placement: { prefer_not: [] }, set_by: [] };
}

test('program_start reports em_model.matches=false when observed ≠ staffed, and never parks/switches/pins', async () => {
  const scout = { parked: 0, switched: 0, pinned: 0 };
  const { db, deps, calls } = harness({
    // Spies for every plausible lead-switch seam: NONE of them may be touched here.
    parkSession: () => { scout.parked += 1; },
    park: () => { scout.parked += 1; },
    leadSwitch: () => { scout.switched += 1; },
    switchLeadModel: () => { scout.switched += 1; },
    applyLaunchModelPin: () => { scout.pinned += 1; },
    insertLeadModelPin: () => { scout.pinned += 1; },
  });
  withEmModelRows(db, { provider: 'claude', modelId: 'model-alpha' });
  deps.staffingDeps = { getSetting: (key, def) => (key === 'staffing_defaults' ? staffingRow('model-beta') : def), listModelOptions: () => [] };

  const result = await startProgram({ callerSessionId: 'sess-em', title: 'prog-one' }, deps);
  assert.deepEqual(result.em_model, { harness: 'claude-code', observed: 'model-alpha', staffed: 'model-beta', matches: false });
  assert.deepEqual(scout, { parked: 0, switched: 0, pinned: 0 }, 'becoming an EM never parks, switches or pins the caller');
  assert.deepEqual(calls.renamed, [{ sessionId: 'sess-em', title: 'prog-one', source: 'program' }], 'only the existing title writer ran');
});

test('program_start reports em_model.matches=true when observed === staffed', async () => {
  const { db, deps } = harness();
  withEmModelRows(db, { provider: 'claude', modelId: 'model-beta' });
  deps.staffingDeps = { getSetting: (key, def) => (key === 'staffing_defaults' ? staffingRow('model-beta') : def), listModelOptions: () => [] };
  const result = await startProgram({ callerSessionId: 'sess-em', title: 'prog-one' }, deps);
  assert.deepEqual(result.em_model, { harness: 'claude-code', observed: 'model-beta', staffed: 'model-beta', matches: true });
});

test('an unknown harness or an unknown side answers null fields (never a refusal)', async () => {
  // A provider CTM does not map (neither claude nor codex) → harness null, staffed null, matches null.
  const unknown = harness();
  withEmModelRows(unknown.db, { provider: 'opencode', modelId: 'model-alpha' });
  unknown.deps.staffingDeps = { getSetting: (key, def) => (key === 'staffing_defaults' ? staffingRow('model-beta') : def), listModelOptions: () => [] };
  const un = await startProgram({ callerSessionId: 'sess-em', title: 'prog-one' }, unknown.deps);
  assert.deepEqual(un.em_model, { harness: null, observed: 'model-alpha', staffed: null, matches: null });

  // A codex caller with no staffed EM entry: harness maps, but staffed is null → matches null.
  const codex = harness();
  withEmModelRows(codex.db, { provider: 'codex', modelId: 'model-alpha' });
  const cx = await startProgram({ callerSessionId: 'sess-em', title: 'prog-one' }, codex.deps);
  assert.deepEqual(cx.em_model, { harness: 'codex-cli', observed: 'model-alpha', staffed: null, matches: null });

  // No startup_tasks row: the observed side is unknown → matches null.
  const noRow = harness();
  withEmModelRows(noRow.db, { provider: 'claude' });
  noRow.deps.staffingDeps = { getSetting: (key, def) => (key === 'staffing_defaults' ? staffingRow('model-beta') : def), listModelOptions: () => [] };
  const nr = await startProgram({ callerSessionId: 'sess-em', title: 'prog-one' }, noRow.deps);
  assert.deepEqual(nr.em_model, { harness: 'claude-code', observed: null, staffed: 'model-beta', matches: null });
});

test('an unreadable em_model read answers null fields and never refuses /sa', async () => {
  // Neither core table exists on this handle: both reads throw, and /sa still succeeds with nulls.
  const { deps } = harness();
  const result = await startProgram({ callerSessionId: 'sess-em', title: 'prog-one' }, deps);
  assert.deepEqual(result.em_model, { harness: null, observed: null, staffed: null, matches: null });
  assert.ok(result.program_id, 'a torn em_model read is not a refusal');
});

test('lane_message by a non-EM is refused not_em; the EM enqueues one lane.message event', async () => {
  const { store, deps } = harness();
  const started = await startProgram({ callerSessionId: 'sess-em', slug: 'prog-one' }, deps);
  const lane = store.mutate('programLaneCreate', {
    programId: started.program_id, slug: 'lane-one', title: 'prog-one/lane-one', laneClass: 'implementation',
    whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: '/repo', ctmSessionId: 'sess-tl',
    createdAt: '2026-11-06T00:00:00.000Z',
  });

  await assert.rejects(
    () => laneMessage({ callerSessionId: 'sess-tl', ticketId: lane.ticket_id, text: 'hi' }, deps),
    (error) => error.code === 'not_em',
  );

  const sent = await laneMessage({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, text: 'the gate is green' }, deps);
  assert.ok(Number.isFinite(sent.event_id), 'an event id comes back');
  const event = deps.db.prepare('SELECT kind, target_ctm_session_id, payload_json FROM program_events WHERE id = ?').get(sent.event_id);
  assert.equal(event.kind, 'lane.message');
  assert.equal(event.target_ctm_session_id, 'sess-tl');
  // The payload names the EM that sent it.
  assert.deepEqual(JSON.parse(event.payload_json), { text: 'the gate is green', from: 'sess-em' });
});

// lane_end now also closes the session; with no
// closer wired the end still stands and says why. The close itself is covered by tests/program-ops-lane-close.test.js.
test('lane_end marks the lane ended and keeps the lane bound to its session', async () => {
  const { store, deps } = harness();
  const started = await startProgram({ callerSessionId: 'sess-em', slug: 'prog-one' }, deps);
  const lane = store.mutate('programLaneCreate', {
    programId: started.program_id, slug: 'lane-one', title: 'prog-one/lane-one', laneClass: 'implementation',
    whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: '/repo', ctmSessionId: 'sess-tl',
    createdAt: '2026-11-06T00:00:00.000Z',
  });

  const result = await laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'completed', reason: 'done' }, deps);
  assert.equal(result.ok, true);
  assert.deepEqual(result.session, { state: 'failed', code: 'close_unavailable' });

  const after = getLane(deps.db, lane.ticket_id);
  assert.equal(after.ctmSessionId, 'sess-tl', 'the lane stays bound to its session (closed, never unbound)');
  assert.equal(after.ended.outcome, 'completed');
  assert.equal(after.ended.by, 'em');

  await assert.rejects(
    () => laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'nope' }, deps),
    (error) => error.code === 'invalid_request',
  );
});

// Ending a lane clears the marker its OWN worktree carries. The marker
// (lib/program/lane-marker.js) names this ticket and is what the pre-commit hook reads to pick the
// focused pre-check tier — a marker left behind gates the NEXT lane to run in that worktree as a lane
// that no longer exists. Only a git workspace CTM created for this lane alone is touched: an ADOPTED
// workspace is the owner's own (cleared, if stale, at adopt time) and a folder lane has no worktree.
test('lane_end clears the lane marker of its own git worktree, and only that one', async () => {
  const cleared = [];
  const { store, deps } = harness({
    clearLaneMarker: async (args) => { cleared.push(args); return { removed: true, previousTicketId: 'lane_old' }; },
  });
  const started = await startProgram({ callerSessionId: 'sess-em', slug: 'prog-one' }, deps);
  const laneWith = (slug, workspace) => {
    const lane = store.mutate('programLaneCreate', {
      programId: started.program_id, slug, title: `prog-one/${slug}`, laneClass: 'implementation',
      whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: '/repo', ctmSessionId: `sess-${slug}`,
      createdAt: '2026-11-06T00:00:00.000Z',
    });
    store.mutate('programLaneUpdate', {
      ticketId: lane.ticket_id, placementJson: JSON.stringify({ machine: 'box-1', workspace }),
      updatedAt: '2026-11-06T00:00:00.000Z',
    });
    return lane;
  };

  const gitLane = laneWith('lane-git', { kind: 'git', path: '/repo/.claude/worktrees/lane-git', branch: 'lane-git' });
  const ended = await laneEnd({ callerSessionId: 'sess-em', ticketId: gitLane.ticket_id, outcome: 'stopped' }, deps);
  assert.equal(ended.ok, true, 'the end still stands');
  assert.deepEqual(cleared, [{ worktreePath: '/repo/.claude/worktrees/lane-git' }], 'the lane\'s own worktree marker is cleared');

  const adoptedLane = laneWith('lane-adopted', { kind: 'git', path: '/repo', branch: 'main', adopted: true });
  const adoptedEnd = await laneEnd({ callerSessionId: 'sess-em', ticketId: adoptedLane.ticket_id, outcome: 'stopped' }, deps);
  assert.equal(adoptedEnd.ok, true);
  assert.equal(cleared.length, 1, 'an ADOPTED workspace is the owner\'s own — this lane does not clear it');

  const folderLane = laneWith('lane-folder', { kind: 'folder', path: '/repo/folder', branch: null });
  const folderEnd = await laneEnd({ callerSessionId: 'sess-em', ticketId: folderLane.ticket_id, outcome: 'stopped' }, deps);
  assert.equal(folderEnd.ok, true);
  assert.equal(cleared.length, 1, 'a folder lane has no worktree and no marker');
});

test('a marker that cannot be cleared is reported, never fatal (the end is already written)', async () => {
  const { store, deps } = harness({
    clearLaneMarker: async () => { throw new Error('EACCES: permission denied'); },
  });
  const started = await startProgram({ callerSessionId: 'sess-em', slug: 'prog-two' }, deps);
  const lane = store.mutate('programLaneCreate', {
    programId: started.program_id, slug: 'lane-unwritable', title: 'prog-two/lane-unwritable', laneClass: 'implementation',
    whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: '/repo', ctmSessionId: 'sess-unwritable',
    createdAt: '2026-11-06T00:00:00.000Z',
  });
  store.mutate('programLaneUpdate', {
    ticketId: lane.ticket_id,
    placementJson: JSON.stringify({ machine: 'box-1', workspace: { kind: 'git', path: '/repo/wt', branch: 'b' } }),
    updatedAt: '2026-11-06T00:00:00.000Z',
  });

  const result = await laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'stopped' }, deps);
  assert.equal(result.ok, true, 'a failed marker clear never un-ends the lane');
  assert.equal(getLane(deps.db, lane.ticket_id).ended.outcome, 'stopped');
});

test('adopt creates a lane row plus a membership row with role tl', async () => {
  const { store, deps } = harness();
  const started = await startProgram({ callerSessionId: 'sess-em', slug: 'prog-one' }, deps);

  const adopted = await adoptSession({
    callerSessionId: 'sess-em', ctm_session_id: 'sess-existing', lane_slug: 'lane-x', lane_class: 'implementation', scope_md: 'sc',
  }, deps);
  assert.ok(adopted.ticket_id);

  const member = getMember(deps.db, 'sess-existing');
  assert.equal(member.role, 'tl');
  assert.equal(member.ticketId, adopted.ticket_id);
  assert.equal(member.programId, started.program_id);

  const lane = getLane(deps.db, adopted.ticket_id);
  assert.equal(lane.ctmSessionId, 'sess-existing');
  // An adopted lane's title is the LANE's own name — the program contributes no prefix.
  assert.equal(lane.title, 'lane-x');
  assert.equal(listLanes(deps.db, started.program_id).length, 1);

  await assert.rejects(
    () => adoptSession({ callerSessionId: 'sess-em', ctm_session_id: 'sess-other', lane_slug: 'l', lane_class: 'nonsense' }, deps),
    (error) => error.code === 'invalid_request',
  );
});

test('program_start adopts each listed session (/sa adopt in the same call)', async () => {
  const { deps } = harness();
  const started = await startProgram({ callerSessionId: 'sess-em', slug: 'prog-one', adopt_session_ids: ['sess-a', 'sess-b'] }, deps);
  assert.equal(getMember(deps.db, 'sess-a').role, 'tl');
  assert.equal(getMember(deps.db, 'sess-b').role, 'tl');
  assert.equal(listLanes(deps.db, started.program_id).length, 2);
});

// --- escalation + program_lane_model ------------------------------------------------------

const TL_STAFFING = Object.freeze({
  v: 1, em: {}, tl: { 'claude-code': { model: 'claude-opus-4-5', effort: 'high' } },
  placement: { prefer_not: [] }, set_by: [],
});

/** A program with ONE lane whose stored model_choice is given verbatim. */
async function laneWorld({ modelChoice = { tier: 'economy', model: 'deepseek-v4p1-flash', route: 'routed-deepseek', effort: null, reason: 'lane_class_economy_eligible', source: 'rule' }, laneClass = 'mechanical', harnessId = 'claude-code' } = {}) {
  const { db, store, deps, calls } = harness({
    staffingDeps: { getSetting: (key, def) => (key === 'staffing_defaults' ? TL_STAFFING : def), listModelOptions: async () => [] },
  });
  const started = await startProgram({ callerSessionId: 'sess-em', slug: 'prog-esc' }, deps);
  const lane = store.mutate('programLaneCreate', {
    programId: started.program_id, slug: 'lane-esc', title: 'prog-esc/lane-esc', laneClass,
    whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: '/repo', ctmSessionId: 'sess-tl',
    harness: harnessId, modelChoiceJson: JSON.stringify(modelChoice), createdAt: '2026-11-06T00:00:00.000Z',
  });
  store.mutate('programMemberUpsert', { ctmSessionId: 'sess-tl', programId: started.program_id, role: 'tl', ticketId: lane.ticket_id, joinedAt: '2026-11-06T00:00:00.000Z' });
  return { db, store, deps, calls, programId: started.program_id, ticketId: lane.ticket_id };
}

function appendReport(store, ticketId, state, at) {
  return store.mutate('programReportAppend', { ticketId, ctmSessionId: 'sess-tl', state, summary: state, at });
}

test('escalationTrigger is pure — T1, T2, T3, else null', () => {
  assert.deepEqual(
    escalationTrigger({ reports: [{ state: 'blocked' }, { state: 'failed' }] }),
    { trigger: 'T1', evidence: { states: ['failed', 'blocked'] } },
    'T1: the two newest reports are blocked/failed (newest first)',
  );
  assert.equal(escalationTrigger({ reports: [{ state: 'blocked' }, { state: 'progress' }] }), null);
  assert.deepEqual(
    escalationTrigger({ landingJobs: [{ state: 'failed', branch: 'b1' }, { state: 'failed', branch: 'b1' }, { state: 'failed', branch: 'b2' }] }),
    { trigger: 'T2', evidence: { branch: 'b1', failures: 2 } },
    'T2: two landing failures on the SAME branch',
  );
  assert.equal(escalationTrigger({ landingJobs: [{ state: 'failed', branch: 'b1' }, { state: 'failed', branch: 'b2' }] }), null);
  assert.deepEqual(escalationTrigger({ stallCount: 3 }), { trigger: 'T3', evidence: { stall_count: 3 } });
  assert.equal(escalationTrigger({ stallCount: 2 }), null);
});

test('two consecutive blocked reports on an economy lane switch it to the TL default at that boundary', async () => {
  const w = await laneWorld();
  const switched = [];
  const deps = { ...w.deps, switchLeadModel: async (args) => { switched.push(args); return { ok: true }; } };
  appendReport(w.store, w.ticketId, 'progress', '2026-11-06T01:00:00.000Z');
  appendReport(w.store, w.ticketId, 'blocked', '2026-11-06T02:00:00.000Z');
  appendReport(w.store, w.ticketId, 'blocked', '2026-11-06T03:00:00.000Z');

  const result = await applyReportBoundary({ ticketId: w.ticketId }, deps);
  assert.equal(result.escalated, true);
  assert.equal(result.trigger, 'T1');
  const choice = getLane(w.db, w.ticketId).modelChoice;
  assert.equal(choice.tier, 'default');
  assert.equal(choice.model, 'claude-opus-4-5', 'the TL staffing default');
  assert.equal(choice.source, 'escalation');
  assert.equal(choice.reason, 'T1', 'the trigger IS the reason');
  assert.deepEqual(switched, [{ sessionId: 'sess-tl', model: 'claude-opus-4-5', route: null, effort: 'high', reason: 'T1' }]);
  // The EM hears about it as ONE lane.stage-style event.
  const event = w.db.prepare("SELECT kind, payload_json FROM program_events WHERE kind = 'lane.stage' ORDER BY id DESC LIMIT 1").get();
  assert.ok(event, 'an escalation event is enqueued to the EM');
  assert.equal(JSON.parse(event.payload_json).trigger, 'T1');
});

test('T2 (two landing failures on one branch) and T3 (stall_count 3) escalate too', async () => {
  const t2 = await laneWorld();
  const t2result = await escalateAtBoundary(
    { lane: getLane(t2.db, t2.ticketId), reports: [], landingJobs: [{ state: 'failed', branch: 'prog-esc-lane-esc' }, { state: 'failed', branch: 'prog-esc-lane-esc' }], stallCount: 0 },
    t2.deps,
  );
  assert.equal(t2result.trigger, 'T2');
  assert.equal(getLane(t2.db, t2.ticketId).modelChoice.reason, 'T2');

  const t3 = await laneWorld();
  const t3result = await escalateAtBoundary({ lane: { ...getLane(t3.db, t3.ticketId), stallCount: 3 }, reports: [], landingJobs: [], stallCount: 3 }, t3.deps);
  assert.equal(t3result.trigger, 'T3');
  assert.equal(getLane(t3.db, t3.ticketId).modelChoice.source, 'escalation');
});

// Widening Q1 to admit `implementation` does NOT change escalation — the T1/T2/T3 tiers are what
// keeps a lane that is struggling off the cheaper tier, applied at its next report boundary.
test('an `implementation` economy lane that hits T1 escalates to the default tier', async () => {
  const w = await laneWorld({ laneClass: 'implementation' });
  assert.equal(getLane(w.db, w.ticketId).modelChoice.tier, 'economy', 'the lane starts on the delegate default');
  const switched = [];
  const deps = { ...w.deps, switchLeadModel: async (args) => { switched.push(args); return { ok: true }; } };
  appendReport(w.store, w.ticketId, 'progress', '2026-11-06T01:00:00.000Z');
  appendReport(w.store, w.ticketId, 'failed', '2026-11-06T02:00:00.000Z');
  appendReport(w.store, w.ticketId, 'blocked', '2026-11-06T03:00:00.000Z');

  const result = await applyReportBoundary({ ticketId: w.ticketId }, deps);
  assert.equal(result.escalated, true);
  assert.equal(result.trigger, 'T1');
  const choice = getLane(w.db, w.ticketId).modelChoice;
  assert.equal(choice.tier, 'default', 'the implementation lane is moved OFF the delegate default');
  assert.equal(choice.model, 'claude-opus-4-5', 'onto the TL staffing default');
  assert.equal(choice.source, 'escalation');
  assert.equal(choice.reason, 'T1', 'the trigger IS the reason');
  assert.deepEqual(switched, [{ sessionId: 'sess-tl', model: 'claude-opus-4-5', route: null, effort: 'high', reason: 'T1' }]);
});

test('a lane ALREADY on the TL default never escalates — and its verdict is still computed', async () => {
  const w = await laneWorld({ modelChoice: { tier: 'default', model: 'claude-opus-4-5', route: null, effort: 'high', reason: 'tl_staffing_default', source: 'rule' } });
  appendReport(w.store, w.ticketId, 'blocked', '2026-11-06T02:00:00.000Z');
  appendReport(w.store, w.ticketId, 'blocked', '2026-11-06T03:00:00.000Z');
  // The guard is "not on the TL default" — this lane IS on it, so nothing switches.
  const result = await applyReportBoundary({ ticketId: w.ticketId }, w.deps);
  assert.equal(result.escalated, false);
  // The same-model case now REFUSES by
  // name — the escalation target IS this lane's model.
  assert.equal(result.reason, 'escalation_target_same_model');
  // …but the verdict was computed for it anyway.
  assert.equal(result.trigger, 'T1');
  assert.equal(getLane(w.db, w.ticketId).modelChoice.source, 'rule', 'the choice is untouched');
});

test('program_lane_model: not_em, reason_required, an economy refusal on a risky lane, and a pending change applied at the next report', async () => {
  const w = await laneWorld({ modelChoice: { tier: 'default', model: 'claude-opus-4-5', route: null, effort: 'high', reason: 'tl_staffing_default', source: 'rule' }, laneClass: 'mechanical' });

  await assert.rejects(
    () => laneModel({ callerSessionId: 'sess-tl', ticketId: w.ticketId, tier: 'default', reason: 'x' }, w.deps),
    (error) => error.code === 'not_em',
  );
  await assert.rejects(
    () => laneModel({ callerSessionId: 'sess-em', ticketId: w.ticketId, tier: 'default' }, w.deps),
    (error) => error.code === 'reason_required',
  );

  // Economy on a risky lane: refused with the default-only reason.
  const risky = await laneWorld({ laneClass: 'risky', modelChoice: { tier: 'default', model: 'claude-opus-4-5', route: null, effort: 'high', reason: 'tl_staffing_default', source: 'rule' } });
  await assert.rejects(
    () => laneModel({ callerSessionId: 'sess-em', ticketId: risky.ticketId, tier: 'economy', reason: 'try it' }, { ...risky.deps, delegateDefault: { model: 'deepseek-v4p1-flash', route: 'routed-deepseek' }, routeHealth: () => ({ healthy: true }) }),
    (error) => {
      assert.equal(error.code, 'economy_not_allowed');
      assert.equal(error.reason, 'lane_class_default_only');
      return true;
    },
  );

  // A valid request is PENDING, not applied: never mid-turn.
  const scheduled = await laneModel({ callerSessionId: 'sess-em', ticketId: w.ticketId, tier: 'economy', reason: 'this lane is mechanical work', scope_paths: [`${CTM_DIR}/lib/program/report.js`] }, {
    ...w.deps, delegateDefault: { model: 'deepseek-v4p1-flash', route: 'routed-deepseek' }, routeHealth: () => ({ healthy: true }),
  });
  assert.deepEqual(scheduled, { scheduled_at_next_boundary: true });
  const pending = getLane(w.db, w.ticketId).modelChoice;
  assert.equal(pending.tier, 'default', 'the stored choice has NOT changed yet');
  assert.equal(pending.pending.tier, 'economy');

  // …and the next report boundary applies it.
  appendReport(w.store, w.ticketId, 'progress', '2026-11-06T04:00:00.000Z');
  const switched = [];
  const result = await applyReportBoundary({ ticketId: w.ticketId }, {
    ...w.deps,
    delegateDefault: { model: 'deepseek-v4p1-flash', route: 'routed-deepseek' },
    routeHealth: () => ({ healthy: true }),
    switchLeadModel: async (args) => { switched.push(args); return { ok: true }; },
  });
  assert.equal(result.applied, true);
  const applied = getLane(w.db, w.ticketId).modelChoice;
  assert.equal(applied.tier, 'economy');
  assert.equal(applied.model, 'deepseek-v4p1-flash');
  assert.equal(applied.pending, undefined, 'the pending marker is cleared');
  assert.equal(switched.length, 1, 'the session is parked + relaunched once, at the boundary');
});

// The EM's `{tier:'default'}` after an escalation ALREADY rewrote the
// row to the target model. The old `switchIfNeeded` compared the resolved choice against the lane row and
// early-returned — so the request was silently dropped and the session kept running the old model. The fix
// requests the switch unconditionally and lets the service no-op a true same-model pick.
test('a pending em_override equal to the model the row already names IS still switched', async () => {
  const w = await laneWorld({
    modelChoice: { tier: 'default', model: 'claude-opus-4-5', route: null, effort: 'high', reason: 'T1', source: 'escalation' },
    laneClass: 'implementation',
  });
  const scheduled = await laneModel({ callerSessionId: 'sess-em', ticketId: w.ticketId, tier: 'default', reason: 're-apply the TL default' }, w.deps);
  assert.deepEqual(scheduled, { scheduled_at_next_boundary: true });

  const switched = [];
  const result = await applyReportBoundary({ ticketId: w.ticketId }, {
    ...w.deps, switchLeadModel: async (args) => { switched.push(args); return { ok: true }; },
  });
  assert.equal(result.applied, true);
  assert.equal(switched.length, 1, 'the switch IS requested even though the row already names the target model');
  assert.equal(switched[0].sessionId, 'sess-tl');
  assert.equal(switched[0].model, 'claude-opus-4-5');
  assert.equal(getLane(w.db, w.ticketId).modelChoice.source, 'em_override', 'the pending choice is the recorded one');
  assert.equal(getLane(w.db, w.ticketId).modelChoice.model_switch_failed, undefined, 'a successful switch records no failure');
});

test('the report door itself runs the boundary application (handlePostReport path)', async () => {
  const w = await laneWorld();
  appendReport(w.store, w.ticketId, 'failed', '2026-11-06T02:00:00.000Z');
  const recorded = await recordReport(
    { ctmSessionId: 'sess-tl', state: 'failed', summary: 'gate red' },
    { db: w.db, mutate: w.store.mutate, now: () => new Date('2026-11-06T03:00:00.000Z') },
  );
  assert.equal(recorded.ticket_id, w.ticketId);
  // The route's ONE boundary call, exactly as lib/api/programs.js#applyBoundarySafely invokes it.
  const result = await applyReportBoundary({ ticketId: recorded.ticket_id }, w.deps);
  assert.equal(result.trigger, 'T1');
  assert.equal(getLane(w.db, w.ticketId).modelChoice.source, 'escalation');
});

// --- the db-owner PROMISE store (the production shape) ---------------------------------------------

// In production every program-store write is dispatched to the db-owner worker and answers a PROMISE on
// the main thread (server/init/01.js:260 -> lib/db-owner-client.js#invokeOwnerMutation -> request(...)),
// so a module that reads a mutation result without awaiting it reads `undefined` — the created program
// id and the created lane ticket simply vanish. This wrapper is that shape over the same real store,
// and counts concurrent writes: the fix must keep them sequential (`await`), never `Promise.all`.
function promisedStore(store) {
  const ops = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const mutate = (op, args) => {
    ops.push(op);
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    return Promise.resolve(store.mutate(op, args)).finally(() => { inFlight -= 1; });
  };
  return { mutate, ops, maxInFlight: () => maxInFlight };
}

test('over a promise-answering store program_start and program_adopt still answer the ids they minted', async () => {
  const { db, store } = openStore();
  const { mutate, ops, maxInFlight } = promisedStore(store);
  const { deps } = harness({ mutate }, { db, store });

  const started = await startProgram({ callerSessionId: 'sess-em', slug: 'prog-promised', goal_md: 'ship it' }, deps);
  assert.match(String(started.program_id), /^prg_/, 'the created program id came back from the resolved promise');
  assert.equal(getMember(db, 'sess-em').programId, started.program_id, 'the membership row names the real program');

  const adopted = await adoptSession({
    callerSessionId: 'sess-em', ctm_session_id: 'sess-tl', lane_slug: 'lane-1', lane_class: 'implementation',
  }, deps);
  assert.match(String(adopted.ticket_id), /^lane_/, 'the created lane ticket came back from the resolved promise');
  assert.equal(getLane(db, adopted.ticket_id).ctmSessionId, 'sess-tl');
  assert.equal(getMember(db, 'sess-tl').ticketId, adopted.ticket_id);

  assert.equal(maxInFlight(), 1, 'two program-store writes were in flight at once (Promise.all?)');
  // The last op is the adopted session's brief — its lane.message — still one write at a time.
  assert.deepEqual(ops, ['programCreate', 'programMemberUpsert', 'programLaneCreate', 'programMemberUpsert', 'programEventEnqueue']);
});

// --- adopt hardening + release ---

test('sessionExistsIn is the ctm_sessions row, plus the runtime verdict when there is one', () => {
  const { db } = openStore();
  db.exec('CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY, title TEXT)');
  db.prepare("INSERT INTO ctm_sessions (id, title) VALUES ('sess-live', 'one')").run();

  assert.equal(sessionExistsIn(db, 'sess-live'), true, 'a row with no verdict reader is a session');
  assert.equal(sessionExistsIn(db, 'sess-gone'), false, 'no row, no session');
  assert.equal(sessionExistsIn(null, 'sess-live'), false, 'no handle: fail closed');
  assert.equal(sessionExistsIn(db, ''), false, 'no id: fail closed');
  assert.equal(sessionExistsIn(db, 'sess-live', () => 'idle'), true);
  assert.equal(sessionExistsIn(db, 'sess-live', () => 'exited'), false, 'an ended session is refused');
  assert.equal(sessionExistsIn(db, 'sess-live', () => null), true, 'the ledger never held it: the row answers');

  const bare = new Database(':memory:');
  OPEN_DBS.push(bare);
  assert.equal(sessionExistsIn(bare, 'sess-live'), false, 'a database with no ctm_sessions table vouches for nothing');
});

test('program_adopt refuses an unknown session with session_not_found and writes nothing at all', async () => {
  const { db, deps } = harness({ sessionExists: (id) => id !== 'sess-ghost' });
  const started = await startProgram({ callerSessionId: 'sess-em', slug: 'prog-r8' }, deps);

  await assert.rejects(
    () => adoptSession({ callerSessionId: 'sess-em', ctm_session_id: 'sess-ghost', lane_slug: 'lane-g', lane_class: 'implementation', scope_md: 's' }, deps),
    (error) => {
      assert.equal(error.code, 'session_not_found');
      assert.equal(error.ctm_session_id, 'sess-ghost');
      return true;
    },
  );
  assert.equal(listLanes(db, started.program_id).length, 0, 'no lane row was written');
  assert.equal(getMember(db, 'sess-ghost'), null, 'no membership row was written');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM program_events').get().n, 0, 'no event was enqueued');
});

test('a second lane with the same slug is the typed 409 lane_slug_taken, not a raw store error', async () => {
  const { db, store, deps } = harness();
  const started = await startProgram({ callerSessionId: 'sess-em', slug: 'prog-dup' }, deps);

  const first = await adoptSession({ callerSessionId: 'sess-em', ctm_session_id: 'sess-a', lane_slug: 'lane-dup', lane_class: 'implementation' }, deps);
  assert.ok(first.ticket_id);

  await assert.rejects(
    () => adoptSession({ callerSessionId: 'sess-em', ctm_session_id: 'sess-b', lane_slug: 'lane-dup', lane_class: 'implementation' }, deps),
    (error) => {
      assert.equal(error.code, 'lane_slug_taken');
      assert.equal(error.slug, 'lane-dup');
      assert.equal(error.program_id, started.program_id);
      return true;
    },
  );
  assert.equal(getMember(db, 'sess-b'), null, 'the refused adopt left no membership row');
  assert.equal(listLanes(db, started.program_id).length, 1, 'and no second lane');
  // The SAME slug in ANOTHER program is not a conflict (the store's UNIQUE is per program).
  const other = await startProgram({ callerSessionId: 'sess-em2', slug: 'prog-other' }, deps);
  await store.mutate('programLaneCreate', {
    programId: other.program_id, slug: 'lane-dup', title: 'prog-other/lane-dup', laneClass: 'implementation',
    whySession: 'multi_wp', scopeMd: 's', sourceMd: '', repoRoot: '', ctmSessionId: null, createdAt: '2026-11-06T00:00:00.000Z',
  });
  assert.equal(listLanes(db, other.program_id).length, 1);
});

test('adopt enqueues exactly ONE lane.message, carrying the lane brief, to the adopted session', async () => {
  const { db, deps } = harness();
  await startProgram({ callerSessionId: 'sess-em', title: 'prog-brief' }, deps);

  const adopted = await adoptSession({
    callerSessionId: 'sess-em', ctm_session_id: 'sess-existing', lane_slug: 'lane-brief', lane_class: 'implementation',
    scope_md: 'do the thing end to end', source_md: 'the owner said so', why_session: 'owner_conversation',
  }, deps);

  const events = db.prepare("SELECT target_ctm_session_id, payload_json FROM program_events WHERE kind = 'lane.message'").all();
  assert.equal(events.length, 1, 'exactly one brief event');
  assert.equal(events[0].target_ctm_session_id, 'sess-existing');
  const text = JSON.parse(events[0].payload_json).text;
  assert.match(text, /^# Program lane brief/, 'the same brief a launched lane gets (renderLaneBrief)');
  assert.match(text, new RegExp(`Lane: lane-brief \\(${adopted.ticket_id}\\)`));
  // The brief names the program by its LABEL, never by a slug.
  assert.match(text, /^Program: prog-brief$/m);
  assert.match(text, /do the thing end to end/);
  assert.match(text, /the owner said so/, 'the original source rides the brief verbatim');
});

test('the LOCAL adopt path records the model the session ACTUALLY runs, with source adopted', async () => {
  const { db, deps } = harness({
    delegateDefault: { model: 'model-alpha', route: 'portkey-example-route' },
    routeHealth: () => ({ healthy: true }),
  });
  // The two rows this case reads: the routed truth (`session_lead_route`) and the provider's own record.
  db.exec(`CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY, title TEXT DEFAULT '');
    CREATE TABLE IF NOT EXISTS agent_sessions (agent_session_id TEXT, ctm_session_id TEXT, provider TEXT, model TEXT DEFAULT '', model_selected TEXT DEFAULT '');
    CREATE TABLE IF NOT EXISTS session_lead_route (ctm_session_id TEXT PRIMARY KEY, agent TEXT, route_id TEXT, model TEXT);`);
  db.prepare('INSERT INTO session_lead_route (ctm_session_id, agent, route_id, model) VALUES (?, ?, ?, ?)')
    .run('sess-routed', 'claude', 'portkey-example-route', 'model-alpha');
  await startProgram({ callerSessionId: 'sess-em', title: 'prog-adopt-model' }, deps);

  const adopted = await adoptSession({
    callerSessionId: 'sess-em', ctm_session_id: 'sess-routed', lane_slug: 'lane-routed', lane_class: 'mechanical',
    scope_md: 'do the thing', source_md: 'the owner said so',
  }, deps);

  const stored = getLane(db, adopted.ticket_id).modelChoice;
  assert.equal(stored.model, 'model-alpha', 'the session\'s real model, read from its own rows');
  assert.equal(stored.route, 'portkey-example-route');
  assert.equal(stored.source, 'adopted');
  assert.equal(stored.reason, 'adopted_session');
  assert.equal(stored.tier, 'economy', 'it is on the delegate default this box read');
  assert.deepEqual(stored.refusals, []);
  assert.deepEqual(stored.signal, { q1: true, q2: true, q3: true, q4: true, q5: true });
  assert.deepEqual(stored.delegate_default, { model: 'model-alpha', lane: 'routed', route: 'portkey-example-route' });
  // The lane row also carries the harness the choice was read for.
  assert.equal(getLane(db, adopted.ticket_id).harness, 'claude-code');

  // One `Model:` line in the brief the session receives, and it is the real one.
  const event = db.prepare("SELECT payload_json FROM program_events WHERE kind = 'lane.message' ORDER BY id DESC LIMIT 1").get();
  const text = JSON.parse(event.payload_json).text;
  assert.equal((text.match(/^Model: /gm) || []).length, 1, 'exactly one Model: line');
  assert.match(text, /^Model: model-alpha \(portkey-example-route\) · tier=delegate default · why=adopted_session$/m);
});

test('an adopted session whose model cannot be read records model_unknown — never a guess', async () => {
  const { db, deps } = harness();
  await startProgram({ callerSessionId: 'sess-em', title: 'prog-adopt-unknown' }, deps);

  const adopted = await adoptSession({
    callerSessionId: 'sess-em', ctm_session_id: 'sess-unreadable', lane_slug: 'lane-u', lane_class: 'mechanical',
  }, deps);

  const stored = getLane(db, adopted.ticket_id).modelChoice;
  assert.equal(stored.model, null);
  assert.equal(stored.tier, 'default');
  assert.equal(stored.source, 'adopted');
  assert.deepEqual(stored.refusals, ['model_unknown']);
});

test('release deletes the membership, ends the lane, tells the session — and it can be adopted again', async () => {
  const { db, deps } = harness();
  const started = await startProgram({ callerSessionId: 'sess-em', title: 'prog-rel' }, deps);
  const adopted = await adoptSession({ callerSessionId: 'sess-em', ctm_session_id: 'sess-tl', lane_slug: 'lane-1', lane_class: 'implementation' }, deps);
  assert.equal(getMember(db, 'sess-tl').role, 'tl');

  await assert.rejects(
    () => releaseLane({ callerSessionId: 'sess-tl', ticketId: adopted.ticket_id, reason: 'x' }, deps),
    (error) => error.code === 'not_em',
  );
  await assert.rejects(
    () => releaseLane({ callerSessionId: 'sess-em', ticketId: adopted.ticket_id }, deps),
    (error) => error.code === 'reason_required',
  );
  await assert.rejects(
    () => releaseLane({ callerSessionId: 'sess-em', ticketId: 'lane_nope', reason: 'x' }, deps),
    (error) => error.code === 'lane_unknown',
  );

  const released = await releaseLane({ callerSessionId: 'sess-em', ticketId: adopted.ticket_id, reason: 'owner wants it back' }, deps);
  assert.deepEqual(released, { released: true });

  assert.equal(getMember(db, 'sess-tl'), null, 'the membership row is gone');
  const lane = getLane(db, adopted.ticket_id);
  assert.equal(lane.ended.by, 'em');
  assert.equal(lane.ended.outcome, 'dropped');
  assert.equal(lane.ended.reason, 'owner wants it back');

  const notice = db.prepare("SELECT target_ctm_session_id, payload_json FROM program_events WHERE kind = 'lane.message' ORDER BY id DESC LIMIT 1").get();
  assert.equal(notice.target_ctm_session_id, 'sess-tl', 'the session is told, not killed');
  // The notice names the program by its LABEL and carries the program id beside it.
  const noticeText = JSON.parse(notice.payload_json).text;
  assert.match(noticeText, /released from program "prog-rel" \(prg_[0-9a-f]{16}\): owner wants it back/);
  assert.ok(noticeText.includes(started.program_id), 'the program id rides the notice');

  // The one-program-per-session rule is measured by membership: released, so it adopts clean again.
  const again = await adoptSession({ callerSessionId: 'sess-em', ctm_session_id: 'sess-tl', lane_slug: 'lane-1b', lane_class: 'implementation' }, deps);
  assert.equal(getMember(db, 'sess-tl').ticketId, again.ticket_id);
  assert.equal(listLanes(db, started.program_id).length, 2);
});

// --- adopt-ended-lane: an old lane that ENDED no longer blocks the session forever ------
// The observed stuck state: `program_members` has one deleter (`releaseLane`, runtime-bearer only) and
// no MCP tool or CTM button reaches it, so a session whose lane ended sits `already_member` for good.
// The rule under test is lib/program/program-ops.js#staleMembershipReason: a row whose program ENDED,
// whose ticket names NO lane, or whose lane ENDED is a leftover, not a membership.

/**
 * Program A holding `sess-tl` on one lane, plus program B (the adopter). `endTheLane` ends A's lane
 * row while LEAVING its membership behind — the leftover shape this rule exists for; `endTheProgram`
 * additionally writes the flip the way `program_end` does. `endProgram` itself also sweeps A's
 * memberships, so the row this rule exists for is exactly the LEFTOVER one a failed sweep — or
 * an EM session already gone — leaves behind.
 *
 * The lane here is ADOPTED, and ending an
 * adopted lane through `laneEnd` now RELEASES the session (the membership row is deleted), so that door
 * can no longer build the leftover. The state is written directly instead — the lane row gets the same
 * `ended_json` `laneEnd` used to write, and the member row STAYS (`programMemberDelete` is not called),
 * which is precisely the stale-membership shape under test.
 */
async function takeOverWorld(deps, { endTheLane = false, endTheProgram = false } = {}) {
  const a = await startProgram({ callerSessionId: 'sess-em-a', title: 'prog-a' }, deps);
  const adoptedIntoA = await adoptSession({
    callerSessionId: 'sess-em-a', ctm_session_id: 'sess-tl', lane_slug: 'lane-a', lane_class: 'implementation',
  }, deps);
  if (endTheLane || endTheProgram) {
    await deps.mutate('programLaneUpdate', {
      ticketId: adoptedIntoA.ticket_id,
      endedJson: JSON.stringify({ at: '2026-11-06T00:00:00.000Z', by: 'em', outcome: 'dropped', reason: 'work is over' }),
      updatedAt: '2026-11-06T00:00:00.000Z',
    });
  }
  if (endTheProgram) {
    await deps.mutate('programUpdate', {
      id: a.program_id,
      state: 'ended',
      endedAt: '2026-11-06T00:00:00.000Z',
      endedJson: JSON.stringify({ at: '2026-11-06T00:00:00.000Z', by: 'em', outcome: 'dropped', reason: 'done' }),
      updatedAt: '2026-11-06T00:00:00.000Z',
      fromStates: ['active'],
    });
  }
  const b = await startProgram({ callerSessionId: 'sess-em-b', title: 'prog-b' }, deps);
  return { a, b, adoptedIntoA };
}

/** The `lane.message` events written on `programId`, oldest first — narrowed to one target when
 * given (a program's own adopt brief goes to its LANE, so "was the EM told?" must name the EM). */
function laneMessagesOn(db, programId, target = null) {
  const rows = db.prepare("SELECT target_ctm_session_id, payload_json FROM program_events WHERE kind = 'lane.message' AND program_id = ? ORDER BY id")
    .all(String(programId));
  return target === null ? rows : rows.filter((row) => row.target_ctm_session_id === target);
}

test('adopt-ended-lane: an ENDED lane in program A no longer blocks — the row is taken over', async () => {
  const { db, deps } = harness();
  const { a, b, adoptedIntoA } = await takeOverWorld(deps, { endTheLane: true });
  // An ordinary adopt's result is exactly the object it always was: no `took_over` without a takeover.
  assert.equal('took_over' in adoptedIntoA, false);

  const taken = await adoptSession({
    callerSessionId: 'sess-em-b', ctm_session_id: 'sess-tl', lane_slug: 'lane-b', lane_class: 'implementation',
  }, deps);

  assert.deepEqual(taken.took_over, {
    program_id: a.program_id, ticket_id: adoptedIntoA.ticket_id, reason: 'lane_ended',
  });
  // The one-program-per-session rule holds AFTER the takeover: exactly one membership row and it is B's (the stale one was deleted
  // through the one mutation a membership ends by, before the new one was written).
  const member = getMember(db, 'sess-tl');
  assert.equal(member.programId, b.program_id);
  assert.equal(member.ticketId, taken.ticket_id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM program_members WHERE ctm_session_id = ?').get('sess-tl').n, 1);
  // A's lane row itself is untouched — ending a membership is not deleting history.
  assert.equal(getLane(db, adoptedIntoA.ticket_id).ended.outcome, 'dropped');
  // …and A's EM is told ONCE, through releaseLane's own writer.
  const notices = laneMessagesOn(db, a.program_id, 'sess-em-a');
  assert.equal(notices.length, 1, 'exactly one takeover notice');
  assert.match(JSON.parse(notices[0].payload_json).text, /lane taken over: session sess-tl .*: lane_ended/);
  // B's own brief still goes to the adopted session (the normal adopt path is unchanged).
  const briefs = laneMessagesOn(db, b.program_id);
  assert.equal(briefs.length, 1);
  assert.equal(briefs[0].target_ctm_session_id, 'sess-tl');
});

test('adopt-ended-lane: a member row with NO lane is taken over (no_lane)', async () => {
  const { db, deps } = harness();
  const a = await startProgram({ callerSessionId: 'sess-em-a', title: 'prog-a' }, deps);
  // The stuck shape: a membership whose ticket names no lane row at all.
  await deps.mutate('programMemberUpsert', {
    ctmSessionId: 'sess-tl', programId: a.program_id, role: 'tl', ticketId: null, joinedAt: '2026-11-06T00:00:00.000Z',
  });
  const b = await startProgram({ callerSessionId: 'sess-em-b', title: 'prog-b' }, deps);

  const taken = await adoptSession({
    callerSessionId: 'sess-em-b', ctm_session_id: 'sess-tl', lane_slug: 'lane-b', lane_class: 'implementation',
  }, deps);

  assert.deepEqual(taken.took_over, { program_id: a.program_id, ticket_id: null, reason: 'no_lane' });
  assert.equal(getMember(db, 'sess-tl').programId, b.program_id);
  assert.equal(listLanes(db, a.program_id).length, 0, 'A never had a lane to end');
  // An ACTIVE A has an EM, so the notice still goes out.
  assert.equal(laneMessagesOn(db, a.program_id, 'sess-em-a').length, 1);
});

test('adopt-ended-lane: a LIVE program\'s EM (no lane row) is never taken over', async () => {
  const { db, deps } = harness();
  const a = await startProgram({ callerSessionId: 'sess-em-a', title: 'prog-a' }, deps);
  await startProgram({ callerSessionId: 'sess-em-b', title: 'prog-b' }, deps);

  await assert.rejects(
    () => adoptSession({ callerSessionId: 'sess-em-b', ctm_session_id: 'sess-em-a', lane_slug: 'lane-b', lane_class: 'implementation' }, deps),
    (error) => error.code === 'already_member',
  );
  assert.equal(getMember(db, 'sess-em-a').programId, a.program_id, 'the EM row is untouched');
});

test('adopt-ended-lane: a row whose program ENDED is taken over (program_ended), lane or no lane', async () => {
  const { db, deps } = harness();
  // A's lane is ended first, so this also pins the
  // precedence: the program — the umbrella fact — is the reason a takeover reports, not the lane.
  const { a, b } = await takeOverWorld(deps, { endTheProgram: true });

  const taken = await adoptSession({
    callerSessionId: 'sess-em-b', ctm_session_id: 'sess-tl', lane_slug: 'lane-b', lane_class: 'implementation',
  }, deps);

  assert.equal(taken.took_over.reason, 'program_ended');
  assert.equal(taken.took_over.program_id, a.program_id);
  assert.equal(getMember(db, 'sess-tl').programId, b.program_id);
  // A non-active program has no EM target, so nothing is written for it — never a forever-pending
  // event for a session that cannot be reached.
  assert.equal(laneMessagesOn(db, a.program_id, 'sess-em-a').length, 0, 'an ended program is not notified');
});

test('adopt-ended-lane: a LIVE lane in another program still refuses already_member', async () => {
  const { db, deps } = harness();
  const { a, b, adoptedIntoA } = await takeOverWorld(deps); // nothing ended: a real membership

  await assert.rejects(
    () => adoptSession({ callerSessionId: 'sess-em-b', ctm_session_id: 'sess-tl', lane_slug: 'lane-b', lane_class: 'implementation' }, deps),
    (error) => error.code === 'already_member',
  );
  assert.equal(getMember(db, 'sess-tl').programId, a.program_id, 'the row is untouched');
  assert.equal(getLane(db, adoptedIntoA.ticket_id).ended, null, 'the lane is still live');
  assert.equal(listLanes(db, b.program_id).length, 0, 'the refused adopt wrote nothing');
  assert.equal(laneMessagesOn(db, a.program_id, 'sess-em-a').length, 0, 'and nobody was notified');
});

test('adopt-ended-lane: re-adopting into the SAME program is not a transfer — still already_member', async () => {
  const { db, deps } = harness();
  // Even with A's own lane ENDED: the caller is A, and A is not taking the session over from anybody.
  const { a, adoptedIntoA } = await takeOverWorld(deps, { endTheLane: true });

  await assert.rejects(
    () => adoptSession({ callerSessionId: 'sess-em-a', ctm_session_id: 'sess-tl', lane_slug: 'lane-a2', lane_class: 'implementation' }, deps),
    (error) => error.code === 'already_member',
  );
  assert.equal(getMember(db, 'sess-tl').ticketId, adoptedIntoA.ticket_id);
  assert.equal(listLanes(db, a.program_id).length, 1, 'no second lane in A');
});

// A program is identified only by `programs.id`; its label is its EM session's title, read when
// shown. `program_start` takes no slug (and tolerates — ignores — one), never renames a caller
// that already has a name, and never burns a title.

/** A `ctm_sessions` row per [id, title] — the table the rule reads (a bare program store has none). */
function withSessionTitles(db, rows) {
  db.exec('CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY, title TEXT)');
  const stmt = db.prepare('INSERT OR REPLACE INTO ctm_sessions (id, title) VALUES (?, ?)');
  for (const [id, title] of rows) stmt.run(id, title);
  return db;
}

test('program_start succeeds with no slug, and a passed slug is neither stored nor echoed', async () => {
  const bare = harness();
  const withoutSlug = await startProgram({ callerSessionId: 'sess-em' }, bare.deps);
  assert.ok(withoutSlug.program_id, 'no slug is not a refusal');
  assert.equal(withoutSlug.slug, undefined, 'the response carries no slug');

  const { db, deps } = harness();
  const result = await startProgram({ callerSessionId: 'sess-em', slug: 'prog-one', title: 'real title' }, deps);
  assert.ok(result.program_id);
  assert.equal(result.slug, undefined, 'the ignored slug is not echoed');
  const row = db.prepare('SELECT slug, title FROM programs WHERE id = ?').get(result.program_id);
  assert.equal(row.title, 'real title');
  // The dead column holds the program's own id — not the passed value, and not empty.
  assert.equal(row.slug, result.program_id);
  assert.notEqual(row.slug, 'prog-one');
});

test('two programs may carry the same title, and an ended one does not burn it', async () => {
  const { db, deps } = harness();
  const first = await startProgram({ callerSessionId: 'sess-a', title: 'oss' }, deps);
  const second = await startProgram({ callerSessionId: 'sess-b', title: 'oss' }, deps);
  assert.ok(first.program_id && second.program_id, 'the same title is not a conflict (no untyped 500)');
  assert.notEqual(first.program_id, second.program_id);

  await deps.mutate('programUpdate', { id: first.program_id, state: 'ended', endedAt: '2026-11-06T01:00:00.000Z' });
  const third = await startProgram({ callerSessionId: 'sess-c', title: 'oss' }, deps);
  assert.ok(third.program_id, 'a program starts after an ended one with the same title');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM programs WHERE title = 'oss'").get().n, 3);
});

test('a named caller keeps its own title; only an unnamed caller is renamed', async () => {
  const named = harness();
  withSessionTitles(named.db, [['sess-named', 'my oss work']]);
  const kept = await startProgram({ callerSessionId: 'sess-named', title: 'oss' }, named.deps);
  assert.deepEqual(named.calls.renamed, [], 'the owner-named session is never renamed');
  assert.equal(kept.title_set, false);
  assert.equal(named.db.prepare("SELECT title FROM ctm_sessions WHERE id = 'sess-named'").get().title, 'my oss work');
  const namedProgram = getProgram(named.db, kept.program_id);
  assert.equal(namedProgram.title, 'oss', 'programs.title keeps the start-time copy');
  assert.equal(namedProgram.label, 'my oss work', 'the label is the EM session title');

  const unnamed = harness();
  withSessionTitles(unnamed.db, [['sess-blank', '']]);
  const renamed = await startProgram({ callerSessionId: 'sess-blank', title: 'oss' }, unnamed.deps);
  assert.deepEqual(unnamed.calls.renamed, [{ sessionId: 'sess-blank', title: 'oss', source: 'program' }], 'an unnamed caller IS named');
  assert.equal(renamed.title_set, true);
  assert.equal(getProgram(unnamed.db, renamed.program_id).label, 'oss', 'the fallback is programs.title');
});

// The /sa EM name is a PROGRAM name — the door must hand the existing rename
// op `source:'program'` (rank 40, `user_renamed` 0), never the owner's own tier-1 rename. The op
// itself (workers/db-owner-worker) is proved against a real temp-db in
// tests/session-rename-live-title-authority.test.js; here the door's dispatch is pinned.
test('program_start dispatches the program name as source \'program\' (never a tier-1 rename)', async () => {
  const { deps, calls } = harness();
  await startProgram({ callerSessionId: 'sess-program-named', title: 'oss' }, deps);
  assert.equal(calls.renamed.length, 1, 'exactly one title write');
  assert.equal(calls.renamed[0].source, 'program', 'the door marks the write as a program name');
  assert.equal(calls.renamed[0].userRenamed, undefined, 'the door never claims the owner rename');

  // The door never writes a title when the caller already owns one: the owner's name is
  // untouched, and the program still gets its start-time title.
  const owned = harness();
  withSessionTitles(owned.db, [['sess-owned', 'owner name']]);
  const kept = await startProgram({ callerSessionId: 'sess-owned', title: 'oss' }, owned.deps);
  assert.deepEqual(owned.calls.renamed, [], 'a named owner is never renamed by /sa');
  assert.equal(kept.title_set, false);
});

test('programLabel — EM title wins, then programs.title, then sa <last 4 of the id>', () => {
  assert.equal(programLabel({ id: 'prg_1234abcd', title: 'own', em_title: 'em name' }), 'em name');
  assert.equal(programLabel({ id: 'prg_1234abcd', title: 'own', em_title: '   ' }), 'own', 'a blank EM title falls through');
  assert.equal(programLabel({ id: 'prg_1234abcd', title: '', em_title: null }), 'sa abcd');
  assert.equal(programLabel({ id: '', title: '', em_title: '' }), 'sa');
  assert.equal(programLabel(null), 'sa');
});

test('getProgramLabel follows an EM rename on the next read', async () => {
  const { db, deps } = harness();
  withSessionTitles(db, [['sess-em', 'first name']]);
  const started = await startProgram({ callerSessionId: 'sess-em' }, deps);
  assert.equal(getProgramLabel(db, started.program_id), 'first name');
  assert.equal(getProgram(db, started.program_id).label, 'first name');

  db.prepare("UPDATE ctm_sessions SET title = 'second name' WHERE id = 'sess-em'").run();
  assert.equal(getProgramLabel(db, started.program_id), 'second name', 'the label is read, never stored');
  assert.equal(getProgramLabel(db, 'prg_0000dead'), 'sa dead', 'an unknown program still gets a stable label');
});

test('no code under lib/program/ or lib/api/programs.js reads the retired program name', () => {
  const libDir = path.join(__dirname, '..', 'lib', 'program');
  const files = fs.readdirSync(libDir).filter((name) => name.endsWith('.js')).map((name) => path.join(libDir, name));
  files.push(path.join(__dirname, '..', 'lib', 'api', 'programs.js'));
  const forbidden = ['program.slug', 'programSlug', 'getProgramBySlug', 'p.slug'];
  const offenders = [];
  for (const file of files) {
    fs.readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
      for (const token of forbidden) {
        if (line.includes(token)) offenders.push(`${path.relative(path.join(__dirname, '..'), file)}:${index + 1} contains ${token}`);
      }
    });
  }
  assert.deepEqual(offenders, [], `these lines still read the retired program name:\n${offenders.join('\n')}`);
});

//
// The EM resumes its OWN lane. Liveness is read once, inside the op — never by the caller — so
// there is no check-then-act race; a parked lane spends exactly one wake, the same
// `_wakeLifecycleSession` the UI's Resume click uses. A live lane is a no-op.
//
// The same door over HTTP — POST /api/programs/lanes/:ticket/resume answers the EM 200 with the
// wake verdict (and is what lib/auth-rules.js's `respond` row covers).
//
// Tier: unit. In-memory SQLite; no port.

/** A program whose EM is `sess-em`, plus one lane. Options drive the refusals below. */
async function programWithLane(deps, options = {}) {
  const started = await startProgram({ callerSessionId: 'sess-em', title: 'prog-one' }, deps);
  const lane = deps.mutate('programLaneCreate', {
    programId: started.program_id, slug: 'lane-one', title: 'prog-one/lane-one', laneClass: 'implementation',
    whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: '/repo',
    ctmSessionId: options.ctmSessionId === undefined ? 'sess-tl' : options.ctmSessionId,
    machineId: options.machineId || '',
    createdAt: '2026-11-06T00:00:00.000Z',
  });
  return { started, lane };
}

test('the EM resumes a parked lane — state waking and exactly one wake with the program-lane-resume source', async () => {
  const calls = [];
  const { deps } = harness({
    laneLiveness: (id) => { calls.push(['liveness', id]); return { state: 'parked', parked_at: 1762000000000, park_reason: 'rss-budget' }; },
    wakeSession: async (id, opts) => { calls.push(['wake', id, opts]); return true; },
  });
  const { lane } = await programWithLane(deps);

  const result = await laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, deps);

  assert.equal(result.ok, true);
  assert.equal(result.ticket_id, lane.ticket_id);
  assert.equal(result.state, 'waking');
  assert.deepEqual(result.liveness, { state: 'parked', parked_at: 1762000000000, park_reason: 'rss-budget' });
  assert.deepEqual(calls, [
    ['liveness', 'sess-tl'],
    ['wake', 'sess-tl', { source: 'program-lane-resume' }],
  ], 'one liveness read and ONE wake — the op pre-checks for the caller, never the caller for it');
});

test('a live lane answers live and never touches the wake primitive', async () => {
  const calls = [];
  const { deps } = harness({
    laneLiveness: (id) => { calls.push(['liveness', id]); return { state: 'live', parked_at: null, park_reason: null }; },
    wakeSession: async () => { calls.push(['wake']); return true; },
  });
  const { lane } = await programWithLane(deps);

  const result = await laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, deps);
  assert.equal(result.state, 'live');
  assert.deepEqual(calls, [['liveness', 'sess-tl']], 'a live lane is never woken');
});

test('a deferred lane is woken too (a boot/restore placeholder is asleep as well)', async () => {
  const calls = [];
  const { deps } = harness({
    laneLiveness: () => ({ state: 'deferred', parked_at: null, park_reason: null }),
    wakeSession: async (id, opts) => { calls.push([id, opts]); return true; },
  });
  const { lane } = await programWithLane(deps);

  const result = await laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, deps);
  assert.equal(result.state, 'waking');
  assert.deepEqual(calls, [['sess-tl', { source: 'program-lane-resume' }]]);
});

test('a lane TL and a stranger are both refused not_em', async () => {
  const { deps } = harness({
    laneLiveness: () => ({ state: 'parked' }),
    wakeSession: async () => { throw new Error('never reached'); },
  });
  const { started, lane } = await programWithLane(deps);
  deps.mutate('programMemberUpsert', {
    ctmSessionId: 'sess-tl', programId: started.program_id, role: 'tl', ticketId: lane.ticket_id, joinedAt: '2026-11-06T00:00:00.000Z',
  });

  for (const caller of ['sess-tl', 'sess-stranger', '']) {
    await assert.rejects(
      () => laneResume({ callerSessionId: caller, ticketId: lane.ticket_id }, deps),
      (error) => error.code === 'not_em',
      `${caller || '(no identity)'} is not the EM`,
    );
  }
});

test('an unknown ticket and a lane with no session are refused lane_unknown', async () => {
  const { deps } = harness({ laneLiveness: () => ({ state: 'parked' }), wakeSession: async () => true });
  const { lane } = await programWithLane(deps, { ctmSessionId: null });

  await assert.rejects(
    () => laneResume({ callerSessionId: 'sess-em', ticketId: 'lane_nope' }, deps),
    (error) => error.code === 'lane_unknown',
  );
  await assert.rejects(
    () => laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, deps),
    (error) => error.code === 'lane_unknown',
  );
});

// An ended lane is now REOPENED by resume (its own
// cases live in tests/program-ops-lane-close.test.js); only an ended PROGRAM still refuses.
test('a lane of an ended program is refused lane_ended', async () => {
  const programEnded = harness({ laneLiveness: () => ({ state: 'parked' }), wakeSession: async () => true });
  const second = await programWithLane(programEnded.deps);
  programEnded.deps.mutate('programUpdate', { id: second.started.program_id, state: 'ended', endedAt: '2026-11-06T01:00:00.000Z' });
  await assert.rejects(
    () => laneResume({ callerSessionId: 'sess-em', ticketId: second.lane.ticket_id }, programEnded.deps),
    (error) => error.code === 'lane_ended',
  );
});

test('a lane whose session lives on another machine is refused lane_remote', async () => {
  const { deps } = harness({ laneLiveness: () => ({ state: 'parked' }), wakeSession: async () => true });
  const { lane } = await programWithLane(deps, { machineId: 'box-1' });

  await assert.rejects(
    () => laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, deps),
    (error) => error.code === 'lane_remote' && error.machine === 'box-1',
  );
});

test('an absent session is relaunched under its own id, woken with a prompt it can act on', async () => {
  const relaunches = [];
  const { deps } = harness({
    laneLiveness: () => ({ state: 'absent', parked_at: null, park_reason: null }),
    resumeLaneRuntime: async (input) => { relaunches.push(input); return { ok: true, id: input.ctmSessionId }; },
  });
  const { lane } = await programWithLane(deps);

  const result = await laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, deps);

  assert.equal(result.state, 'relaunched');
  assert.equal(result.reopened, undefined, 'the lane was never ended, so nothing is un-ended');
  assert.equal(relaunches.length, 1);
  const relaunch = relaunches[0];
  // The identity fields are exactly the ones the launcher resolves; the prompt is asserted by its own
  // SHAPE (its first line is the brief header, and it names the ticket) rather than pinned word for word.
  assert.deepEqual(
    {
      ctmSessionId: relaunch.ctmSessionId, harness: relaunch.harness, model: relaunch.model,
      effort: relaunch.effort, ticketId: relaunch.ticketId,
    },
    { ctmSessionId: 'sess-tl', harness: null, model: null, effort: null, ticketId: lane.ticket_id },
  );
  const prompt = String(relaunch.launchPrompt || '');
  assert.ok(prompt.startsWith('# Program lane brief'), `the relaunch prompt opens with the brief header — got ${JSON.stringify(prompt.slice(0, 40))}`);
  assert.ok(prompt.includes(lane.ticket_id), 'the relaunch prompt names the lane it wakes');
});

test('an absent session with no relauncher wired is refused resume_launch_failed', async () => {
  const { deps } = harness({ laneLiveness: () => ({ state: 'absent', parked_at: null, park_reason: null }) });
  const { lane } = await programWithLane(deps);

  await assert.rejects(
    () => laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, deps),
    (error) => error.code === 'resume_launch_failed',
  );
});

test('a wake that returns false, or throws, is refused resume_failed', async () => {
  const refused = harness({ laneLiveness: () => ({ state: 'parked' }), wakeSession: async () => false });
  const first = await programWithLane(refused.deps);
  await assert.rejects(
    () => laneResume({ callerSessionId: 'sess-em', ticketId: first.lane.ticket_id }, refused.deps),
    (error) => error.code === 'resume_failed',
  );

  const threw = harness({ laneLiveness: () => ({ state: 'parked' }), wakeSession: async () => { throw new Error('admission refused'); } });
  const second = await programWithLane(threw.deps);
  await assert.rejects(
    () => laneResume({ callerSessionId: 'sess-em', ticketId: second.lane.ticket_id }, threw.deps),
    (error) => error.code === 'resume_failed',
  );
});

//
// The lane door refuses with the CAUSE, never a fixed sentence. The incident's four calls each
// answered "The lane session could not be woken just now; try again in a moment." while the session was
// quarantined — the EM then guessed (wrongly) at the wake budget. These cases pin the two new shapes.

test('a QUARANTINED lane is refused resume_blocked, carrying the block code and message', async () => {
  const { deps } = harness({
    laneLiveness: () => ({ state: 'deferred', parked_at: null, park_reason: null }),
    wakeSessionDetailed: async () => ({
      ok: false, reason: 'resume_blocked',
      block: { code: 'resume_no_frame', message: 'The session did not reach its composer.', deterministic: false },
    }),
  });
  const { lane } = await programWithLane(deps);

  await assert.rejects(
    () => laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, deps),
    (error) => {
      assert.equal(error.code, 'resume_blocked');
      assert.equal(error.ticket_id, lane.ticket_id);
      assert.equal(error.block_code, 'resume_no_frame');
      assert.equal(error.block_message, 'The session did not reach its composer.');
      assert.match(error.message, /The lane's session is blocked: The session did not reach its composer\. \(resume_no_frame\)\./);
      return true;
    },
  );
});

test('the DETAILED wake is preferred; the boolean primitive is the fallback', async () => {
  const calls = [];
  const { deps } = harness({
    laneLiveness: () => ({ state: 'parked' }),
    wakeSessionDetailed: async (id, opts) => { calls.push(['detailed', id, opts]); return { ok: true, state: 'started' }; },
    wakeSession: async (id, opts) => { calls.push(['boolean', id, opts]); return true; },
  });
  const { lane } = await programWithLane(deps);

  const result = await laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, deps);

  assert.equal(result.state, 'waking');
  assert.deepEqual(calls, [['detailed', 'sess-tl', { source: 'program-lane-resume' }]], 'one wake, through the detailed primitive');
});

test('a detailed wake that THROWS refuses resume_failed with the reason and the error\'s own code', async () => {
  const { deps } = harness({
    laneLiveness: () => ({ state: 'parked' }),
    wakeSessionDetailed: async () => { throw Object.assign(new Error('admission refused'), { code: 'wake_capacity_rejected' }); },
  });
  const { lane } = await programWithLane(deps);

  await assert.rejects(
    () => laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, deps),
    (error) => {
      assert.equal(error.code, 'resume_failed');
      assert.equal(error.ticket_id, lane.ticket_id);
      assert.equal(error.reason, 'threw');
      assert.equal(error.error, 'wake_capacity_rejected', 'the cause is carried, never discarded');
      return true;
    },
  );
});

test('every other detailed reason keeps resume_failed and names itself', async () => {
  for (const reason of ['restore_refused', 'no_pty', 'not_in_map', 'replaced']) {
    const { deps } = harness({
      laneLiveness: () => ({ state: 'parked' }),
      wakeSessionDetailed: async () => ({ ok: false, reason }),
    });
    const { lane } = await programWithLane(deps);
    await assert.rejects(
      () => laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, deps),
      (error) => {
        assert.equal(error.code, 'resume_failed');
        assert.equal(error.reason, reason);
        assert.equal(error.error, undefined, 'only a throw carries an error string');
        return true;
      },
    );
  }
  // A missing wake primitive is the same refusal, never a silent success.
  const noWake = harness({ laneLiveness: () => ({ state: 'parked' }) });
  const third = await programWithLane(noWake.deps);
  await assert.rejects(
    () => laneResume({ callerSessionId: 'sess-em', ticketId: third.lane.ticket_id }, noWake.deps),
    (error) => error.code === 'resume_failed',
  );
});

// --- the HTTP door -------------------------------------------------------------------------

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

function jsonReq(payload, { bearer = null, sessionId = null } = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  if (bearer) req.headers.authorization = `Bearer ${bearer}`;
  if (sessionId) req.headers['x-ctm-session-id'] = sessionId;
  return req;
}

// The runtime bearer is the env token lib/runtime-goal-api.js resolves; set it for one test and put
// the environment back exactly as it was (never at module top level).
function withRuntimeToken(token, fn) {
  const previous = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = token;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = previous;
  }
}

test('POST /api/programs/lanes/:ticket/resume answers the EM 200 with the wake verdict', async () => {
  const { db, store } = openStore();
  const programsApi = require('../lib/api/programs');
  const wakes = [];
  programsApi.configure({
    // Production's db module: the program tables live on the core handle and every write goes through
    // the store's single owner-mutation action (the same double tests/program-board-route.test.js uses).
    dbModule: {
      dbFor: () => db,
      getDomainDb: () => db,
      programStoreMutate: (op, args) => store.mutate(op, args),
      getSetting: (_key, def) => def,
      setSetting: () => {},
      flushWal: () => {},
    },
    // The server-scope readers server/init/14.js injects: the runtime session map and the ONE wake
    // primitive. The lane's session is a PARKED placeholder, so the door wakes it.
    getSession: (id) => (String(id) === 'sess-tl' ? { _restoreDeferred: true, _lifecycleState: 'parked', _parkedAt: 1762000000000, _parkReason: 'rss-budget' } : null),
    wakeSession: async (id, opts) => { wakes.push([id, opts]); return true; },
  });
  const started = store.mutate('programCreate', {
    slug: 'prog-one', title: 'Prog One', emCtmSessionId: 'sess-em', charterJson: '{"goal_md":"ship"}', createdAt: '2026-11-06T00:00:00.000Z',
  });
  store.mutate('programMemberUpsert', { ctmSessionId: 'sess-em', programId: started.id, role: 'em', ticketId: null, joinedAt: '2026-11-06T00:00:00.000Z' });
  const lane = store.mutate('programLaneCreate', {
    programId: started.id, slug: 'lane-one', title: 'Prog One/lane-one', laneClass: 'implementation',
    whySession: 'multi_wp', ctmSessionId: 'sess-tl', createdAt: '2026-11-06T00:00:00.000Z',
  });

    const res = responseRecorder();
  await withRuntimeToken('the-token', () => programsApi._handlers().handlePostLaneResume(
    jsonReq({}, { bearer: 'the-token', sessionId: 'sess-em' }), res, lane.ticket_id,
  ));

  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.ticket_id, lane.ticket_id);
  assert.equal(body.state, 'waking');
  assert.equal(body.liveness.state, 'parked');
  assert.deepEqual(wakes, [['sess-tl', { source: 'program-lane-resume' }]]);
});

// ── the lane-message readability signal ──────────────────
// The lane-message door's half of the ADVISORY readability signal: a flagged message answers 2xx with
// one extra `readability` field, the enqueued payload text is byte-identical to what was sent, an
// unflagged message gets no field, and CTM_MESSAGE_READABILITY=0 turns the field off entirely.
const READABILITY_PIDGIN = 'Same EM968 DATA additional: actual3d8+R31c7 six renderer conflicts mirror our earlier '
  + 'source6 preservation composer wheel fakeNode wrappers saved-scrollback realidentity cleanup status '
  + 'builtins projectDirName serialization 24queueEXPECT moved cases';

function programWorld() {
  const { db, store } = openStore();
  const programsApi = require('../lib/api/programs');
  programsApi.configure({
    dbModule: {
      dbFor: () => db,
      getDomainDb: () => db,
      programStoreMutate: (op, args) => store.mutate(op, args),
      getSetting: (_key, def) => def,
      setSetting: () => {},
      flushWal: () => {},
    },
  });
  const started = store.mutate('programCreate', {
    slug: 'prog-alpha', title: 'Prog Alpha', emCtmSessionId: 'sess-em', charterJson: '{"goal_md":"ship"}',
    createdAt: '2026-11-13T00:00:00.000Z',
  });
  store.mutate('programMemberUpsert', { ctmSessionId: 'sess-em', programId: started.id, role: 'em', ticketId: null, joinedAt: '2026-11-13T00:00:00.000Z' });
  const lane = store.mutate('programLaneCreate', {
    programId: started.id, slug: 'lane-one', title: 'Prog Alpha/lane-one', laneClass: 'implementation',
    whySession: 'multi_wp', ctmSessionId: 'sess-tl', createdAt: '2026-11-13T00:00:00.000Z',
  });
  return { db, store, programsApi, ticketId: lane.ticket_id };
}

test('a flagged lane message returns 2xx with readability, and the stored text is byte-identical', async () => {
  const w = programWorld();
  const res = responseRecorder();
  await withRuntimeToken('the-token', () => w.programsApi._handlers().handlePostLaneMessage(
    jsonReq({ ctm_session_id: 'sess-em', text: READABILITY_PIDGIN }, { bearer: 'the-token' }), res, w.ticketId,
  ));
  assert.equal(res.status, 200, res.body);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.ok(body.readability, 'the advisory field is present');
  assert.match(body.readability.note, /Delivered as written/);
  assert.ok(body.readability.glued_share >= 0.08);
  assert.ok(Array.isArray(body.readability.examples) && body.readability.examples.length <= 5);

  // The message itself is delivered exactly as written — the field is the ONLY difference.
  const stored = w.db.prepare("SELECT payload_json FROM program_events WHERE kind = 'lane.message'").get();
  assert.equal(JSON.parse(stored.payload_json).text, READABILITY_PIDGIN, 'byte-identical payload text');

  // An unflagged message adds no field at all.
  const plain = responseRecorder();
  await withRuntimeToken('the-token', () => w.programsApi._handlers().handlePostLaneMessage(
    jsonReq({ ctm_session_id: 'sess-em', text: 'The gate is green and the branch is merged. Nothing is left for me to do here.' }, { bearer: 'the-token' }), plain, w.ticketId,
  ));
  assert.equal(plain.status, 200, plain.body);
  assert.equal('readability' in JSON.parse(plain.body), false, 'an unflagged message carries no field');
});

test('CTM_MESSAGE_READABILITY=0 removes the field; the message still delivers', async () => {
  const w = programWorld();
  const previous = process.env.CTM_MESSAGE_READABILITY;
  process.env.CTM_MESSAGE_READABILITY = '0';
  try {
    const res = responseRecorder();
    await withRuntimeToken('the-token', () => w.programsApi._handlers().handlePostLaneMessage(
      jsonReq({ ctm_session_id: 'sess-em', text: READABILITY_PIDGIN }, { bearer: 'the-token' }), res, w.ticketId,
    ));
    assert.equal(res.status, 200, res.body);
    assert.equal('readability' in JSON.parse(res.body), false, 'the flag turns the signal off');
    const stored = w.db.prepare("SELECT payload_json FROM program_events WHERE kind = 'lane.message'").get();
    assert.equal(JSON.parse(stored.payload_json).text, READABILITY_PIDGIN, 'the message is unchanged by the flag');
  } finally {
    if (previous === undefined) delete process.env.CTM_MESSAGE_READABILITY;
    else process.env.CTM_MESSAGE_READABILITY = previous;
  }
});
