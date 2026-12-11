'use strict';

// @test-inputs: ../lib/lane-review/final-review.js ../lib/lane-review/constants.js ../lib/lane-review/store.js ../lib/lane-review/reviewer-pick.js ../lib/lane-review/no-progress.js ../lib/lane-review/final-review-flag.js ../lib/storage/lane-review-store.js ../lib/migrations/v86-lane-final-reviews.js ../lib/lane-trial/checkpoint.js ../lib/lane-trial/escalation-inputs.js ../lib/storage/program-store.js ../lib/program/escalation.js ../lib/program/program-ops.js ../lib/program/program-spend.js ../lib/program/store-read.js ../lib/program/lane-marker.js ../lib/program/lane-review-level.js ../../../tools/review-level-check.js ../lib/api/programs.js ../lib/api/programs/

// The OPUS TAKEOVER at settle — two consecutive settled `request_changes` final reviews. These tests drive the REAL
// production boundary (`lib/program/escalation.js#applyReportBoundary`) through the settle, with the
// lead-model switch, the event router, the read pool and the usage ledger all INJECTED — so nothing here
// touches a real session, a real usage DB, a port or a child process beyond the throwaway git repo the
// receipt needs.
//
// A no-progress takeover replaces the retired spend cap in the same file: the READER half is
// lib/lane-trial/escalation-inputs.js#noProgressInputOf (→ the PURE
// lib/lane-review/no-progress.js#noProgressVerdict) and the TRIGGER half is
// lib/program/escalation.js#escalationTrigger/escalateAtBoundary. The pure verdict's own arithmetic
// (minute-counting and exclusion semantics) is tests/lane-review-no-progress.test.js.
//
// Tier: unit. The git spawn lives in tests/helpers/git-repo-fixture.js; the lane delivery, the switch and
// the router are spies.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { gitIn, makeGitRepo } = require('./helpers/git-repo-fixture');
const { createProgramStore } = require('../lib/storage/program-store');
const { createLaneReviewStore } = require('../lib/storage/lane-review-store');
const { readFinalReview, listFinalReviews } = require('../lib/lane-review/store');
const { settleFinalReview, configureFinalReviewEscalation, requestFinalReview } = require('../lib/lane-review/final-review');
// The `--force-t4` harness seed (fair-compare) and the schema it writes into: folded in here (rather
// than a new file) because both exercises drive the SAME T4 detector and final-review DOOR this file
// already requires — see the block at the foot of the file.
const { LANE_FINAL_REVIEWS_DDL } = require('../lib/migrations/v86-lane-final-reviews');
const { FORCED_T4_MARKER, seedForcedRequestChanges } = require('../bin/lib/fair-compare/force-t4');
const { pickReviewer } = require('../lib/lane-review/reviewer-pick');
const { applyReportBoundary, escalateAtBoundary, escalationTrigger } = require('../lib/program/escalation');
const { trialEscalationInputs, finalPolicyInputs, collapseFinalReviewsByHead } = require('../lib/lane-trial/escalation-inputs');
// meta-test: the REAL create-time level rule, the REAL marker writer/reader, and the REAL
// commit-time script (../../../tools/review-level-check.js — oss -> oss, so no seam is needed and no layout
// name is spelled; its own `..`-relative specifiers are what the tools -> memda-oss export rewrites).
const { decideLaneReviewLevel } = require('../lib/program/lane-review-level.js');
const { writeLaneMarker, readLaneMarker } = require('../lib/program/lane-marker.js');
const reviewLevelCheck = require('../../../tools/review-level-check.js');
// The `land submit` door, whose `applyLevelRaise` re-classifies the marker's diff. A
// CTM test reaches it directly (`../lib/…` is oss -> oss), no seam needed.
const { finalReviewPrecheck } = require('../lib/landing/final-review-gate.js');
// The CTM project directory name, resolved rather than spelled (tools/layout-literal-lint.js): the export
// renames `packages/ctm/` -> `packages/ctm/`, so a literal fixture path would go red there.
const { projectDirs } = require('../../../tools/lib-repo-layout.js');
const { noProgressActiveMinutes } = require('../lib/lane-review/final-review-flag');
// Requirement: the PRODUCTION wiring is asserted here too — the registered boundary is the one
// lib/api/programs/init/01.js installs, driven with the REAL `programOpsDeps()` staffing deps.
const programsApi = require('../lib/api/programs');
const escalationModule = require('../lib/program/escalation');
// The once-per-raise lane notice, driven directly here (the report boundary only calls it).
const { notifyRaiseOnce } = require('../lib/program/report');
const { getLane } = require('../lib/program/store-read');

// Invented ids and invented model names only — no real vendor, route or host appears here.
const AT = '2026-11-27T00:00:00.000Z';
const TICKET = 'lane_escalation_1';
const LEAD_SESSION = 'sess-economy-lead';
const WORKER_SESSION = 'sess-reviewer-1';
const TL_MODEL = 'model-opus-tl-default'; // the TL staffing default (the escalation target)
const LEAD_MODEL = 'model-economy-lead'; // the lane's pre-takeover economy model
const H1 = '1'.repeat(40);
const H2 = '2'.repeat(40);

// The frozen TL staffing row, read through lib/program/staffing.js#readStaffing — the ONE reader the
// guard and the resolver share. The target differs from LEAD_MODEL, so a takeover really moves the model.
const TL_STAFFING = Object.freeze({
  v: 1, em: {}, tl: { 'claude-code': { model: TL_MODEL, effort: 'high' } }, placement: { prefer_not: [] }, set_by: [],
});

const LEAD_CHOICE = Object.freeze({
  tier: 'economy', model: LEAD_MODEL, route: null, effort: null, reason: 'economy_default', source: 'rule',
});

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

function memoryDb() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  return db;
}

/**
 * A real program + ONE final-policy lane whose worktree is a throwaway git repo, plus spies for the
 * switch, the router and the lane delivery.
 */
function world(t, { modelChoice = LEAD_CHOICE } = {}) {
  const repo = makeGitRepo({ branch: 'main', prefix: 'ctm-final-review-escalation-' });
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));
  const db = memoryDb();
  const programStore = createProgramStore({ getCoreDb: () => db });
  const laneReviewStore = createLaneReviewStore({ getCoreDb: () => db });
  const programId = programStore.mutate('programCreate', {
    slug: 'prog-escalation', title: 'Program Escalation', emCtmSessionId: 'sess-em',
    charterJson: JSON.stringify({ goal_md: 'go' }), createdAt: AT,
  }).id;
  programStore.mutate('programLaneCreate', {
    programId, slug: 'lane-escalation', title: 'Lane Escalation', laneClass: 'implementation',
    whySession: 'multi_wp', scopeMd: 'Escalate the lane.', ctmSessionId: LEAD_SESSION, harness: 'claude-code',
    createdAt: AT, ticketId: TICKET, modelChoiceJson: JSON.stringify(modelChoice),
    placementJson: { workspace: { kind: 'git', path: repo.dir, branch: 'lane/escalation' } },
  });
  const git = async (cwd, args) => {
    try {
      return { ok: true, stdout: gitIn(cwd)(...args), stderr: '', status: 0 };
    } catch (error) {
      /* expected: git legitimately exits non-zero (an empty cache, a missing ref) — callers read .ok */
      return { ok: false, stdout: error && error.stdout !== undefined ? String(error.stdout) : '', stderr: '', status: null };
    }
  };
  const w = { repo, db, programStore, laneReviewStore, programId, git, deliveries: [], switched: [], events: [] };
  w.deps = () => ({
    db,
    mutate: programStore.mutate,
    laneReviewStoreMutate: (op, args) => laneReviewStore.mutate(op, args),
    git,
    now: () => AT,
    staffingDeps: { getSetting: (key, def) => (key === 'staffing_defaults' ? TL_STAFFING : def), listModelOptions: async () => [] },
    switchLeadModel: async (args) => { w.switched.push(args); return { ok: true }; },
    // Every test before the fresh-takeover flag in this file pins the flag-OFF path — the T4/T7 boundary still
    // switches the live lead's model (today's behaviour, byte-for-byte). The fresh-takeover path is
    // exercised in tests/fresh-takeover.test.js, whose harness passes its own seams instead.
    freshTakeover: () => false,
    router: { enqueue: async (event) => { w.events.push(event); return { ok: true }; } },
    // The final-policy seam: an injected marker reader (never the fs), the fix-request reader and
    // the read-pool/`getDbPath` pair the T7 no-progress read pages through. The REAL boundary reads all
    // of these.
    readLaneMarker: async () => ({ reviewPolicy: 'final' }),
    readFixRequests: async () => [],
    listLaneSessionIds: () => [LEAD_SESSION, WORKER_SESSION],
    runReadPoolOp: () => {},
    getDbPath: () => '/nonexistent/ctm-usage.db',
    deliverToLane: async (args) => { w.deliveries.push(args); },
    // The settle's escalation seam wires the REAL boundary (the same one production registers).
    applyReportBoundary: (input, deps) => applyReportBoundary(input, deps),
  });
  return w;
}

/** A `requested` row, exactly as `requestFinalReview` leaves it. */
function insertRequested(w, { id, round, head, leadModel = LEAD_MODEL }) {
  w.laneReviewStore.mutate('insertFinalReview', {
    id, ticketId: TICKET, round, head, mergeBase: 'b'.repeat(40), patchId: null,
    leadModel, workerCtmSessionId: WORKER_SESSION, workerGeneration: 1,
    reviewerMode: 'fresh', reviewerReason: 'flag_default', reviewerModel: TL_MODEL, reviewerRoute: 'opencode',
    state: 'requested', verdict: null, confidence: null, findingsCount: null, invalidReason: null,
    escalatedTrigger: null, requestedAt: AT, settledAt: null,
  });
  return id;
}

function verdictBlock(obj) {
  return `Review prose.\n\n\`\`\`final-review-verdict\n${JSON.stringify(obj)}\n\`\`\`\n`;
}

/** Settle one round: insert the requested row, then settle it with the given verdict + findings. */
function settleRound(w, deps, { id, round, head, verdict, findings = [] }) {
  insertRequested(w, { id, round, head });
  return settleFinalReview({
    reviewId: id, workerCtmSessionId: WORKER_SESSION, terminalStatus: 'completed',
    reportText: verdictBlock({ head, verdict, confidence: 40, findings }),
  }, deps);
}

/** A blocking finding, in the shapes the parser accepts. */
function blocking(id, status, over = {}) {
  return { id, status, severity: 'blocking', file: 'lib/a.js', line: 3, text: `${id} is wrong`, ...over };
}

// ===================================================================================================
// T4 — the second consecutive request_changes on an economy lead hands off to the TL default
// ===================================================================================================

test('two consecutive rc settles escalate to the TL default, record T4 and send ONE handoff', async (t) => {
  const w = world(t);
  const deps = w.deps();

  const first = await settleRound(w, deps, { id: 'frv_a1', round: 1, head: H1, verdict: 'request_changes', findings: [blocking('F1-1', 'new')] });
  assert.equal(first.escalation, null, 'one rc is not a takeover');
  assert.equal(w.switched.length, 0);
  assert.equal(w.deliveries.length, 1, 'round 1 delivers the ordinary correction');
  assert.equal(w.deliveries[0].kind, 'correction');

  const second = await settleRound(w, deps, {
    id: 'frv_a2', round: 2, head: H2, verdict: 'request_changes',
    findings: [blocking('F1-1', 'persisting'), blocking('F2-1', 'new', { file: 'lib/b.js', line: 9 })],
  });

  assert.equal(second.delivered, 'handoff');
  assert.equal(second.escalation.trigger, 'T4');
  assert.equal(w.switched.length, 1, 'exactly ONE switch request');
  assert.equal(w.switched[0].model, TL_MODEL, 'to the TL staffing default');

  const row = readFinalReview(w.db, 'frv_a2');
  assert.equal(row.state, 'done', 'the settled row is preserved');
  assert.equal(row.escalatedTrigger, 'T4', 'the trigger is recorded on the row');

  assert.equal(w.deliveries.length, 2, 'exactly ONE handoff message (plus round 1\'s correction)');
  const handoff = w.deliveries[1];
  assert.equal(handoff.kind, 'correction');
  assert.match(handoff.text, /^\[CTM takeover\]/);
  assert.equal(handoff.text.includes('Blocking findings:'), false, 'the correction is NOT also sent');
  assert.match(handoff.text, /F1-1/, 'every open blocking finding id rides the handoff');
  assert.match(handoff.text, /F2-1/);
  assert.match(handoff.text, /trigger T4/);
  assert.match(handoff.text, new RegExp(`from ${LEAD_MODEL} to ${TL_MODEL}`));
  assert.match(handoff.text, /Fix forward, never reset\./);

  // The lane row was switched, not restarted — the same lane, a new recorded model.
  const lane = getLane(w.db, TICKET);
  assert.equal(lane.modelChoice.model, TL_MODEL);
  assert.equal(lane.modelChoice.source, 'escalation');
  assert.ok(!lane.ended, 'a takeover is a handoff, never a lane end');
});

// ===================================================================================================
// An approve (or an invalid round) between two request_changes breaks the streak
// ===================================================================================================

test('rc, approve, rc → NO takeover (the streak is broken by the approve)', async (t) => {
  const w = world(t);
  const deps = w.deps();
  await settleRound(w, deps, { id: 'frv_b1', round: 1, head: H1, verdict: 'request_changes', findings: [blocking('F1-1', 'new')] });
  await settleRound(w, deps, { id: 'frv_b2', round: 2, head: H2, verdict: 'approve', findings: [] });
  const third = await settleRound(w, deps, { id: 'frv_b3', round: 3, head: '3'.repeat(40), verdict: 'request_changes', findings: [blocking('F1-1', 'persisting')] });

  assert.equal(third.escalation, null, 'the newest two are rc, approve — no T4');
  assert.equal(w.switched.length, 0);
  assert.equal(readFinalReview(w.db, 'frv_b3').escalatedTrigger, null);
});

test('rc, invalid, rc → T4 (an invalid row is not a round: it neither counts nor breaks)', async (t) => {
  const w = world(t);
  const deps = w.deps();
  await settleRound(w, deps, { id: 'frv_c1', round: 1, head: H1, verdict: 'request_changes', findings: [blocking('F1-1', 'new')] });
  // An INVALID round — a worker that failed before any report; it settles `invalid`, not `done`.
  insertRequested(w, { id: 'frv_c2', round: 2, head: H2 });
  await settleFinalReview({ reviewId: 'frv_c2', workerCtmSessionId: WORKER_SESSION, terminalStatus: 'failed' }, deps);
  assert.equal(readFinalReview(w.db, 'frv_c2').state, 'invalid');

  const third = await settleRound(w, deps, { id: 'frv_c3', round: 3, head: '3'.repeat(40), verdict: 'request_changes', findings: [blocking('F1-1', 'persisting')] });

  assert.equal(third.escalation.trigger, 'T4', 'the invalid round is invisible to the streak');
  assert.equal(w.switched.length, 1);
  assert.equal(readFinalReview(w.db, 'frv_c3').escalatedTrigger, 'T4');
});

// ===================================================================================================
// A lane already on the TL default refuses the same-model escalation, and the EM sees one event
// ===================================================================================================

test('an Opus-led lane with two rcs gets escalation_target_same_model, no relaunch, one lane.stage event', async (t) => {
  const w = world(t, { modelChoice: { ...LEAD_CHOICE, tier: 'default', model: TL_MODEL, source: 'rule' } });
  const deps = w.deps();
  // Two settled rc final reviews, newest first (T4's evidence), inserted directly — no settle needed.
  for (const [id, round, head] of [['frv_d1', 1, H1], ['frv_d2', 2, H2]]) {
    insertRequested(w, { id, round, head });
    w.laneReviewStore.mutate('settleFinalReviewRow', {
      id, state: 'done', verdict: 'request_changes', confidence: 40, findingsCount: 1,
      invalidReason: null, escalatedTrigger: null, settledAt: AT,
    });
  }

  const result = await applyReportBoundary({ ticketId: TICKET }, deps);
  assert.equal(result.escalated, false, 'nothing is switched');
  assert.equal(result.reason, 'escalation_target_same_model');
  assert.equal(result.trigger, 'T4', 'the verdict that was NOT applied is still reported');
  assert.equal(w.switched.length, 0, 'never a same-model park+relaunch');
  assert.equal(readFinalReview(w.db, 'frv_d2').escalatedTrigger, null, 'no trigger is recorded on a refusal');

  assert.equal(w.events.length, 1, 'exactly one lane.stage event: the EM sees the refusal');
  assert.equal(w.events[0].kind, 'lane.stage');
  assert.equal(w.events[0].payload.reason, 'escalation_target_same_model');
});

// ===================================================================================================
// T7 — the NO-PROGRESS takeover (which replaced
// the retired spend cap T6). The READER gathers the progress timestamps, the open exclusions and the lane's call times, then delegates
// the rule to the pure verdict; the TRIGGER fires T7 LAST (after T5) and refuses a T7 verdict on the TL
// model SILENTLY (no switch, no event, no row).
// ===================================================================================================

const MINUTE = 60000;
const T0 = Date.parse(AT);            // the lane's created_at, and the controlled HEAD progress instant
const T7_NOW_MS = T0 + 360 * MINUTE;  // six hours later — the `now` every reader case runs at
const REVIEWER_SESSION = 'sess-final-reviewer';
const DESCENDANT_SESSION = 'sess-lane-worker';

/** `n` calls, one per distinct minute from `fromMs`. */
function callsOf(n, fromMs = T0) {
  return Array.from({ length: n }, (_, i) => fromMs + i * MINUTE);
}

/**
 * The T7 reader seams over `world()`: a controlled HEAD committer time, a fake usage-ledger pool and a
 * fake usage-limit service. Returns `{ deps, queried }` — `queried` is every session the pool was asked
 * for (so a case can prove a reviewer session is never even read).
 */
function t7Deps(w, {
  nowMs = T7_NOW_MS,
  headCommitterMs = T0,
  calls = {},
  throwOnSession = null,
  throwMessage = null,
  throwCode = null,
  usageLimitEpisodes = [],
  listLaneSessionIds,
  windowMin = 120,
  git: gitOverride,
  runReadPoolOp: poolOverride,
} = {}) {
  const base = w.deps();
  const queried = [];
  const git = gitOverride !== undefined ? gitOverride : async (cwd, args) => {
    if (Array.isArray(args) && args[0] === 'log') {
      if (headCommitterMs === null) return { ok: false, stdout: '', stderr: 'no HEAD', status: 128 };
      return { ok: true, stdout: String(Math.floor(headCommitterMs / 1000)), stderr: '', status: 0 };
    }
    return { ok: false, stdout: '', stderr: '', status: 1 };
  };
  const runReadPoolOp = poolOverride !== undefined ? poolOverride : async (op, payload) => {
    assert.equal(op, 'readUsageLedgerCalls', 'T7 reads only the declared usage-ledger op');
    const id = String(payload.ctmSessionId);
    queried.push(id);
    if (throwOnSession !== null && id === throwOnSession) {
      const fault = new Error(throwMessage || 'usage ledger unreadable');
      if (throwCode) fault.code = throwCode;
      throw fault;
    }
    return { available: true, calls: (calls[id] || []).map((ts) => ({ ts })), next: null };
  };
  const deps = {
    ...base,
    now: () => new Date(nowMs).toISOString(),
    git,
    runReadPoolOp,
    usageLimitService: () => ({ list: () => usageLimitEpisodes }),
    noProgressActiveMinutes: () => windowMin,
  };
  if (typeof listLaneSessionIds === 'function') deps.listLaneSessionIds = listLaneSessionIds;
  else delete deps.listLaneSessionIds;
  return { deps, queried };
}

/** The `worker_sessions` rows the recursive descendant walk reads (the core table is not part of the
 *  program store's schema, so the fixture carries its own). */
function insertWorkers(db, rows) {
  db.exec(`CREATE TABLE IF NOT EXISTS worker_sessions (
    ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT, terminal_at TEXT,
    terminal_status TEXT, launch_json TEXT NOT NULL DEFAULT '')`);
  const stmt = db.prepare(`INSERT INTO worker_sessions
    (ctm_session_id, parent_ctm_session_id, terminal_at, terminal_status, launch_json)
    VALUES (?, ?, ?, ?, ?)`);
  for (const row of rows) {
    stmt.run(row.id, row.parent, row.terminalAt === undefined ? null : row.terminalAt,
      row.terminalStatus === undefined ? null : row.terminalStatus,
      JSON.stringify({ workerProfile: row.profile || 'implementation' }));
  }
}

/** How many `program_events` rows the program has written so far (the durable refusal receipt). */
function countEvents(w) {
  return w.db.prepare('SELECT COUNT(*) AS n FROM program_events').get().n;
}

const FIRE = Object.freeze({ fire: true, active_min: 130, window_min: 120, progress_at: AT, open_exclusions: [] });

test('120 distinct active minutes since the HEAD progress → the verdict fires', async (t) => {
  const w = world(t);
  const { deps, queried } = t7Deps(w, { calls: { [LEAD_SESSION]: callsOf(120) }, listLaneSessionIds: () => [LEAD_SESSION] });
  const inputs = await trialEscalationInputs({ ticketId: TICKET }, deps);

  assert.deepEqual(queried, [LEAD_SESSION]);
  assert.equal(inputs.noProgress.active_min, 120);
  assert.equal(inputs.noProgress.window_min, 120);
  assert.equal(inputs.noProgress.progress_at, new Date(T0).toISOString());
  assert.equal(inputs.noProgress.fire, true);
});

test('a newer HEAD committer time resets the count → no fire', async (t) => {
  // The lane row's created_at is T0; only the lane-branch HEAD is newer than the calls.
  const w = world(t);
  const { deps } = t7Deps(w, {
    headCommitterMs: T0 + 150 * MINUTE,
    calls: { [LEAD_SESSION]: callsOf(120) },
    listLaneSessionIds: () => [LEAD_SESSION],
  });
  const inputs = await trialEscalationInputs({ ticketId: TICKET }, deps);

  assert.equal(inputs.noProgress.progress_at, new Date(T0 + 150 * MINUTE).toISOString());
  assert.equal(inputs.noProgress.fire, false);
});

test('a NEWER progress event resets the count — `model_choice.at` → no fire', async (t) => {
  const w = world(t, { modelChoice: { ...LEAD_CHOICE, at: new Date(T0 + 150 * MINUTE).toISOString() } });
  const { deps } = t7Deps(w, { calls: { [LEAD_SESSION]: callsOf(120) }, listLaneSessionIds: () => [LEAD_SESSION] });
  const inputs = await trialEscalationInputs({ ticketId: TICKET }, deps);

  assert.equal(inputs.noProgress.progress_at, new Date(T0 + 150 * MINUTE).toISOString());
  assert.equal(inputs.noProgress.active_min, 0, 'every call predates the newer progress event');
  assert.equal(inputs.noProgress.fire, false);
});

test('a settled final review after the calls resets the count → no fire', async (t) => {
  const w = world(t);
  insertRequested(w, { id: 'frv_p2', round: 1, head: H1 });
  w.laneReviewStore.mutate('settleFinalReviewRow', {
    id: 'frv_p2', state: 'done', verdict: 'approve', confidence: 90, findingsCount: 0,
    invalidReason: null, escalatedTrigger: null, settledAt: new Date(T0 + 150 * MINUTE).toISOString(),
  });
  const { deps } = t7Deps(w, { calls: { [LEAD_SESSION]: callsOf(120) }, listLaneSessionIds: () => [LEAD_SESSION] });
  const inputs = await trialEscalationInputs({ ticketId: TICKET }, deps);

  assert.equal(inputs.noProgress.progress_at, new Date(T0 + 150 * MINUTE).toISOString());
  assert.equal(inputs.noProgress.fire, false);
});

test('a non-reviewer worker finish after the calls resets the count → no fire', async (t) => {
  const w = world(t);
  insertWorkers(w.db, [{
    id: DESCENDANT_SESSION, parent: LEAD_SESSION, terminalAt: new Date(T0 + 150 * MINUTE).toISOString(),
    terminalStatus: 'exited', profile: 'implementation',
  }]);
  const { deps } = t7Deps(w, { calls: { [LEAD_SESSION]: callsOf(120), [DESCENDANT_SESSION]: callsOf(120) } });
  const inputs = await trialEscalationInputs({ ticketId: TICKET }, deps);

  assert.equal(inputs.noProgress.progress_at, new Date(T0 + 150 * MINUTE).toISOString());
  assert.equal(inputs.noProgress.fire, false);
});

test('a FAILED worker and a REVIEW-profile finish are NOT progress — the verdict still fires', async (t) => {
  const w = world(t);
  insertWorkers(w.db, [
    { id: 'sess-worker-failed', parent: LEAD_SESSION, terminalAt: new Date(T0 + 150 * MINUTE).toISOString(), terminalStatus: 'failed', profile: 'implementation' },
    { id: REVIEWER_SESSION, parent: LEAD_SESSION, terminalAt: new Date(T0 + 150 * MINUTE).toISOString(), terminalStatus: 'exited', profile: 'review' },
  ]);
  const { deps } = t7Deps(w, { calls: { [LEAD_SESSION]: callsOf(120) }, listLaneSessionIds: () => [LEAD_SESSION] });
  const inputs = await trialEscalationInputs({ ticketId: TICKET }, deps);

  assert.equal(inputs.noProgress.progress_at, new Date(T0).toISOString(), 'neither finish is a progress event');
  assert.equal(inputs.noProgress.fire, true);
});

test('a reviewer worker\'s calls are never counted, and its session is never read', async (t) => {
  const w = world(t);
  insertWorkers(w.db, [{ id: REVIEWER_SESSION, parent: LEAD_SESSION, terminalAt: null, terminalStatus: 'running', profile: 'review' }]);
  const { deps, queried } = t7Deps(w, { calls: { [REVIEWER_SESSION]: callsOf(200) } });
  const inputs = await trialEscalationInputs({ ticketId: TICKET }, deps);

  assert.equal(queried.includes(REVIEWER_SESSION), false, 'the reviewer session is not in the T7 read set');
  assert.deepEqual(queried, [LEAD_SESSION]);
  assert.equal(inputs.noProgress.active_min, 0);
  assert.equal(inputs.noProgress.fire, false);
});

test('a NON-reviewer descendant is read and its calls DO count toward the lane', async (t) => {
  const w = world(t);
  insertWorkers(w.db, [{ id: DESCENDANT_SESSION, parent: LEAD_SESSION, terminalAt: null, terminalStatus: 'running', profile: 'implementation' }]);
  const { deps, queried } = t7Deps(w, { calls: { [DESCENDANT_SESSION]: callsOf(120) } });
  const inputs = await trialEscalationInputs({ ticketId: TICKET }, deps);

  assert.deepEqual(queried.sort(), [DESCENDANT_SESSION, LEAD_SESSION].sort());
  assert.equal(inputs.noProgress.active_min, 120);
  assert.equal(inputs.noProgress.fire, true);
});

test('no git seam, no read pool, or a throwing ledger → `noProgress` is null', async (t) => {
  const warnings = [];
  const originalError = console.error;
  console.error = (...args) => warnings.push(args.join(' '));
  try {
    for (const [name, opts] of [
      ['no git seam', { git: null }],
      ['no read pool', { runReadPoolOp: null }],
      ['a throwing ledger', { throwOnSession: LEAD_SESSION }],
    ]) {
      const w = world(t);
      const { deps } = t7Deps(w, { calls: { [LEAD_SESSION]: callsOf(120) }, listLaneSessionIds: () => [LEAD_SESSION], ...opts });
      const inputs = await trialEscalationInputs({ ticketId: TICKET }, deps);
      assert.equal(inputs.noProgress, null, `${name} must answer "no T7", never a takeover on an unread figure`);
    }
    assert.match(warnings.join('\n'), /no-progress read failed/, 'the read fault is REPORTed, not swallowed');
  } finally {
    console.error = originalError;
  }
});

test('a persistent read fault is REPORTed ONCE per lane per process', async (t) => {
  // Ticks the reader every 60 s; without custody a single persistent fault would print one line per
  // lane per minute. Two consecutive failures of the SAME lane (same fault) must produce exactly ONE line.
  const w = world(t);
  const { deps } = t7Deps(w, {
    calls: { [LEAD_SESSION]: callsOf(120) },
    listLaneSessionIds: () => [LEAD_SESSION],
    throwOnSession: LEAD_SESSION,
    throwCode: 'EDEDUPEONCE',
    throwMessage: 'dedupe-once ledger unreadable',
  });
  const warnings = [];
  const originalError = console.error;
  console.error = (...args) => warnings.push(args.join(' '));
  try {
    for (let i = 0; i < 2; i += 1) {
      const inputs = await trialEscalationInputs({ ticketId: TICKET }, deps);
      assert.equal(inputs.noProgress, null, 'every failing tick still answers "no T7"');
    }
  } finally {
    console.error = originalError;
  }
  assert.equal(warnings.filter((line) => line.includes('dedupe-once ledger unreadable')).length, 1,
    'the second identical failure is NOT re-logged');
});

test('a successful read RE-ARMS REPORTing — fail, succeed, fail logs twice', async (t) => {
  const w = world(t);
  const failing = t7Deps(w, {
    calls: { [LEAD_SESSION]: callsOf(120) },
    listLaneSessionIds: () => [LEAD_SESSION],
    throwOnSession: LEAD_SESSION,
    throwCode: 'EDEDUPEREARM',
    throwMessage: 'dedupe-rearm ledger unreadable',
  });
  const healthy = t7Deps(w, { calls: { [LEAD_SESSION]: callsOf(120) }, listLaneSessionIds: () => [LEAD_SESSION] });
  const warnings = [];
  const originalError = console.error;
  console.error = (...args) => warnings.push(args.join(' '));
  try {
    assert.equal((await trialEscalationInputs({ ticketId: TICKET }, failing.deps)).noProgress, null);
    assert.notEqual((await trialEscalationInputs({ ticketId: TICKET }, healthy.deps)).noProgress, null,
      'the healthy tick reads a verdict, clearing the lane\'s fault keys');
    assert.equal((await trialEscalationInputs({ ticketId: TICKET }, failing.deps)).noProgress, null);
  } finally {
    console.error = originalError;
  }
  assert.equal(warnings.filter((line) => line.includes('dedupe-rearm ledger unreadable')).length, 2,
    'recovery re-arms reporting, so the fault after a healthy read is reported afresh');
});

test('each OPEN exclusion kind blocks the reader\'s verdict', async (t) => {
  const openCases = [
    ['em_question', 'em_question', (w) => {
      w.db.prepare('INSERT INTO program_questions (id, ticket_id, question, default_choice, asked_at, due_at, settled_at) VALUES (?,?,?,?,?,?,NULL)')
        .run('q-open', TICKET, 'q?', 'a', new Date(T0 + 10 * MINUTE).toISOString(), new Date(T0 + 60 * MINUTE).toISOString());
    }],
    ['waiting_em', 'waiting_em', (w) => {
      w.db.prepare('INSERT INTO program_reports (ticket_id, ctm_session_id, state, summary, waiting_on_json, at) VALUES (?,?,?,?,?,?)')
        .run(TICKET, LEAD_SESSION, 'waiting', 'waiting', JSON.stringify({ kind: 'em' }), new Date(T0 + 10 * MINUTE).toISOString());
    }],
    ['landing_job', 'landing_job', () => ({
      // A landing job in a NON-terminal state is an OPEN exclusion. It reaches T7 as the
      // `landingJobs` INPUT ARGUMENT of `trialEscalationInputs` — the per-boundary data a caller
      // collected — never as a `deps` key, which a production caller would never set.
      landingJobs: [{ state: 'running', timestamps: { queued: new Date(T0 + 10 * MINUTE).toISOString() } }],
    })],
    ['usage_limit', 'usage_limit', (w, opts) => {
      opts.usageLimitEpisodes = [{ at: new Date(T0 + 10 * MINUTE).toISOString(), sessions: [{ ctmSessionId: LEAD_SESSION }] }];
    }],
    ['final_review', 'final_review', (w) => { insertRequested(w, { id: 'frv_open', round: 1, head: H1 }); }],
  ];

  for (const [name, kind, setup] of openCases) {
    const w = world(t);
    const opts = { calls: { [LEAD_SESSION]: callsOf(120) }, listLaneSessionIds: () => [LEAD_SESSION] };
    const extra = setup(w, opts) || {};
    const { deps } = t7Deps(w, opts);
    const inputs = await trialEscalationInputs({ ticketId: TICKET, ...extra }, deps);
    assert.equal(inputs.noProgress.fire, false, `${name} must block T7`);
    assert.equal(inputs.noProgress.open_exclusions.includes(kind), true, `${name} must read as open with kind ${kind}`);
  }
});

test('a landing job handed to `trialEscalationInputs` opens the exclusion (never read from `deps`)', async (t) => {
  // The landing-job regression: production passes the lane's landing jobs as the `trialEscalationInputs` ARG, and
  // never as `deps.landingJobs`. Before the arg was threaded through to `noProgressInputOf` the reader
  // read `deps.landingJobs` (always undefined), so the exclusion was silently DEAD: this lane fired T7
  // (fire:true, open_exclusions:[]) instead of being held open. 130 active minutes — over the default 120
  // window — so ONLY the missing exclusion could keep `fire` false.
  const jobs = [{ state: 'running', timestamps: { queued: new Date(T0 + 10 * MINUTE).toISOString() } }];

  // Control: the same lane and the same 130 active minutes, but NO landing job → T7 fires.
  const control = await trialEscalationInputs({ ticketId: TICKET },
    t7Deps(world(t), { calls: { [LEAD_SESSION]: callsOf(130) }, listLaneSessionIds: () => [LEAD_SESSION] }).deps);
  assert.equal(control.noProgress.active_min, 130, 'control: 130 distinct active minutes');
  assert.equal(control.noProgress.fire, true, 'control: with no landing job the verdict fires');

  const inputs = await trialEscalationInputs({ ticketId: TICKET, landingJobs: jobs },
    t7Deps(world(t), { calls: { [LEAD_SESSION]: callsOf(130) }, listLaneSessionIds: () => [LEAD_SESSION] }).deps);
  // The open job's exclusion starts at `queued` and runs to `now`, so the calls after it are dropped —
  // the point is only that the exclusion EXISTS, and that it holds a verdict that would otherwise fire.
  assert.equal(inputs.noProgress.open_exclusions.includes('landing_job'), true, 'the landing-job exclusion is open for a running job');
  assert.equal(inputs.noProgress.fire, false, 'an open landing job holds T7 open');
});

test('a CLOSED exclusion does not block, and its window drops the calls inside it', async (t) => {
  const w = world(t);
  insertRequested(w, { id: 'frv_closed', round: 1, head: H1 });
  w.laneReviewStore.mutate('settleFinalReviewRow', {
    id: 'frv_closed', state: 'done', verdict: 'approve', confidence: 90, findingsCount: 0,
    invalidReason: null, escalatedTrigger: null, settledAt: new Date(T0 + 30 * MINUTE).toISOString(),
  });
  // Calls only AFTER the settled review's closed [requested_at, settled_at) window.
  const { deps } = t7Deps(w, { calls: { [LEAD_SESSION]: callsOf(120, T0 + 40 * MINUTE) }, listLaneSessionIds: () => [LEAD_SESSION] });
  const inputs = await trialEscalationInputs({ ticketId: TICKET }, deps);

  assert.deepEqual(inputs.noProgress.open_exclusions, []);
  assert.equal(inputs.noProgress.active_min, 120);
  assert.equal(inputs.noProgress.fire, true);
});

test('the no-progress window flag defaults to 120 active minutes and `0` disables T7', () => {
  // The int flag behind T7, read from its OWN env, never process.env.
  assert.equal(noProgressActiveMinutes({}), 120);
  assert.equal(noProgressActiveMinutes({ CTM_NO_PROGRESS_ACTIVE_MINUTES: '0' }), 0, '0 disables T7');
  assert.equal(noProgressActiveMinutes({ CTM_NO_PROGRESS_ACTIVE_MINUTES: '5' }), 5, 'a short window backs the live dev proof');
});

test('a 0-minute window never fires, whatever the active count (the flag disables T7)', async (t) => {
  const w = world(t);
  const { deps } = t7Deps(w, { calls: { [LEAD_SESSION]: callsOf(300) }, listLaneSessionIds: () => [LEAD_SESSION], windowMin: 0 });
  const inputs = await trialEscalationInputs({ ticketId: TICKET }, deps);

  assert.equal(inputs.noProgress.active_min, 300);
  assert.equal(inputs.noProgress.window_min, 0);
  assert.equal(inputs.noProgress.fire, false);
});

test('a firing T7 verdict on an economy lane switches the lead to the TL default', async (t) => {
  const w = world(t);
  const lane = getLane(w.db, TICKET);
  const result = await escalateAtBoundary({ lane, reports: [], landingJobs: [], noProgress: FIRE }, w.deps());

  assert.equal(result.escalated, true);
  assert.equal(result.trigger, 'T7');
  assert.deepEqual(result.evidence, { active_min: 130, window_min: 120, progress_at: AT });
  assert.equal(w.switched.length, 1, 'exactly ONE switch request');
  assert.equal(w.switched[0].model, TL_MODEL);
  assert.equal(getLane(w.db, TICKET).modelChoice.source, 'escalation');
  assert.equal(w.events.length, 1, 'the EM sees one lane.stage event');
  assert.equal(w.events[0].payload.trigger, 'T7');
});

test('a firing T7 verdict on a TL-model lane refuses SILENTLY — no switch, no event, no row', async (t) => {
  const w = world(t, { modelChoice: { ...LEAD_CHOICE, tier: 'default', model: TL_MODEL, source: 'rule' } });
  const deps = w.deps();
  delete deps.router; // so a non-silent refusal would actually write a program_events row
  const lane = getLane(w.db, TICKET);

  const result = await escalateAtBoundary({ lane, reports: [], landingJobs: [], noProgress: FIRE }, deps);
  assert.equal(result.escalated, false);
  assert.equal(result.reason, 'escalation_target_same_model');
  assert.equal(result.model, TL_MODEL, 'the lane is already on the TL default');
  assert.equal(w.switched.length, 0, 'never a same-model park+relaunch');
  assert.equal(countEvents(w), 0, 'a T7 refusal on the TL model is silent — no lane.stage row');

  // Contrast: the SAME lane on a T1 verdict DOES raise one refusal row — the silence is T7-specific.
  const t1 = await escalateAtBoundary({ lane, reports: [{ state: 'failed' }, { state: 'failed' }], landingJobs: [] }, deps);
  assert.equal(t1.reason, 'escalation_target_same_model');
  assert.equal(t1.trigger, 'T1');
  assert.equal(countEvents(w), 1, 'a T1 refusal on the TL model still reaches the EM');
});


// ===================================================================================================
// A takeover keeps the warm reviewer — the lane is not ended and the pick is unchanged
// ===================================================================================================

test('after a takeover the lane is not ended and the prior reviewer is still warm', async (t) => {
  const w = world(t);
  const deps = w.deps();
  await settleRound(w, deps, { id: 'frv_f1', round: 1, head: H1, verdict: 'request_changes', findings: [blocking('F1-1', 'new')] });
  await settleRound(w, deps, { id: 'frv_f2', round: 2, head: H2, verdict: 'request_changes', findings: [blocking('F1-1', 'persisting')] });
  assert.equal(readFinalReview(w.db, 'frv_f2').escalatedTrigger, 'T4', 'the takeover really happened');

  const lane = getLane(w.db, TICKET);
  assert.ok(!lane.ended, 'a handoff never ends the lane');
  const pick = pickReviewer({
    ticketId: TICKET,
    priorReviews: [{ ticketId: TICKET, workerCtmSessionId: WORKER_SESSION }],
    priorWorkerRow: { ctm_session_id: WORKER_SESSION, terminal_at: AT, terminal_status: 'exited', agent: 'claude' },
    lastCall: { ts: Date.parse(AT), input: 10, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 },
    nowMs: Date.parse(AT) + 60000,
    warmEnabled: true,
    laneEnded: Boolean(lane.ended),
  });
  assert.equal(pick.mode, 'warm', 'the same reviewer re-reviews');
  assert.equal(pick.workerCtmSessionId, WORKER_SESSION);
});

// ===================================================================================================
// PRODUCTION WIRING (dev-proof regression): the boundary lib/api/programs/init/01.js REGISTERS must
// receive the server's REAL staffing deps. The settle's baseDeps defaults `staffingDeps` to `{}`, and a
// naive `{ ...programOpsDeps(), ...d }` let that empty object clobber the server's `getSetting` — so
// `applyReportBoundary` could not resolve the TL default and T4/T6 never switched a lead in production.
// ===================================================================================================

test('PROD WIRING: the REGISTERED escalation boundary passes the server staffingDeps even when the settle deps carry {}', async () => {
  const getSetting = (key, def) => (key === 'staffing_defaults' ? TL_STAFFING : def);
  programsApi.configure({ getSetting, setSetting: () => {}, listModelOptions: async () => [] });

  const captured = [];
  const originalApply = escalationModule.applyReportBoundary;
  // Spy on the module property the registered closure reaches through `require(...)` at call time.
  escalationModule.applyReportBoundary = (input, deps) => { captured.push({ input, deps }); return { escalated: false }; };
  // Capture the boundary init/01.js registered at load (the call returns the PREVIOUS one, then clears it).
  const production = configureFinalReviewEscalation(null);
  try {
    assert.equal(typeof production, 'function', 'init/01.js registered a production escalation boundary');
    // Exactly what the settle's baseDeps hands the boundary: a merged deps whose staffingDeps defaulted to {}.
    await production({ ticketId: TICKET, verdict: 'request_changes' }, { db: {}, staffingDeps: {} });
  } finally {
    escalationModule.applyReportBoundary = originalApply;
    configureFinalReviewEscalation(production); // restore the production boundary
  }

  assert.equal(captured.length, 1, 'the registered boundary called applyReportBoundary once');
  assert.equal(typeof captured[0].deps.staffingDeps.getSetting, 'function', 'the boundary carried a getSetting');
  assert.equal(captured[0].deps.staffingDeps.getSetting, getSetting, 'the server staffingDeps WIN over the settle\'s {}');
});

// ===================================================================================================
// A 'final2' lane's T4 input is COLLAPSED to one verdict per head — one
// round where BOTH reviewers reject is ONE request_changes, not two. The collapse runs in
// lib/lane-trial/escalation-inputs.js#collapseFinalReviewsByHead, driven here through the REAL reader
// (`trialEscalationInputs`) with the lane-review rows injected.
// ===================================================================================================

const FS1 = 'frv_f2_s1';
const FS2 = 'frv_f2_s2';

/** A settled final-review row, camelCase, with its reviewer slot. */
function f2Row(id, head, { slot = 1, verdict = 'request_changes', round = 1, at = AT } = {}) {
  return { id, head, state: 'done', verdict, reviewerSlot: slot, round, requestedAt: at };
}

/** The world's deps with a 'final2' marker and an injected lane-review reader (rows newest first). */
function final2Deps(w, rows) {
  return { ...w.deps(), readLaneMarker: async () => ({ reviewPolicy: 'final2' }), listFinalReviews: () => rows };
}

test("both slots reject ONE head → ONE request_changes (not two)", async (t) => {
  const w = world(t);
  const rows = [f2Row(FS2, H1, { slot: 2, round: 2 }), f2Row(FS1, H1, { slot: 1, round: 1 })];
  const inputs = await trialEscalationInputs({ ticketId: TICKET }, final2Deps(w, rows));

  assert.equal(inputs.checkpointReviews.length, 1, 'the head collapses to a single verdict');
  assert.equal(inputs.checkpointReviews[0].verdict, 'request_changes');
  // …and a single collapsed verdict is NOT a streak: T4 needs two heads.
  assert.equal(escalationTrigger({ checkpointReviews: inputs.checkpointReviews }), null);
});

test('heads A and B each rejected → two consecutive rc → T4 escalates', async (t) => {
  const w = world(t);
  const rows = [
    f2Row('b2', H2, { slot: 2, round: 4 }), f2Row('b1', H2, { slot: 1, round: 3 }),
    f2Row('a2', H1, { slot: 2, round: 2 }), f2Row('a1', H1, { slot: 1, round: 1 }),
  ];
  const inputs = await trialEscalationInputs({ ticketId: TICKET }, final2Deps(w, rows));

  assert.deepEqual(inputs.checkpointReviews.map((r) => r.verdict), ['request_changes', 'request_changes']);
  const trigger = escalationTrigger({ checkpointReviews: inputs.checkpointReviews });
  assert.equal(trigger.trigger, 'T4');
});

test('a head with only ONE settled slot is not yet a verdict', async (t) => {
  const w = world(t);
  const inputs = await trialEscalationInputs({ ticketId: TICKET }, final2Deps(w, [f2Row(FS1, H1, { slot: 1 })]));

  assert.deepEqual(inputs.checkpointReviews, [], 'one settled slot is still in review');
});

test('approve only when EVERY slot approves; a mixed slot is request_changes', async (t) => {
  const w = world(t);
  const rows = [
    f2Row('m2', H2, { slot: 2, verdict: 'request_changes', round: 2 }), f2Row('m1', H2, { slot: 1, verdict: 'approve', round: 1 }),
    f2Row('k2', H1, { slot: 2, verdict: 'approve', round: 4 }), f2Row('k1', H1, { slot: 1, verdict: 'approve', round: 3 }),
  ];
  const inputs = await trialEscalationInputs({ ticketId: TICKET }, final2Deps(w, rows));

  assert.deepEqual(inputs.checkpointReviews.map((r) => r.verdict), ['request_changes', 'approve']);
});

test('collapseFinalReviewsByHead is a no-op for a single-slot policy (a final lane is unchanged)', () => {
  const rows = [f2Row('x2', H2, { round: 2 }), f2Row('x1', H1, { round: 1 })];
  assert.deepEqual(collapseFinalReviewsByHead(rows, 'final'), rows.map((r) => ({ id: r.id, state: r.state, verdict: r.verdict })));
});

test('a non-final2 marker is NOT read as a final lane (the reader stays silent)', async (t) => {
  const w = world(t);
  const deps = { ...w.deps(), readLaneMarker: async () => ({ reviewPolicy: 'checkpoint' }), listFinalReviews: () => [f2Row(FS1, H1)] };
  const inputs = await trialEscalationInputs({ ticketId: TICKET }, deps);
  assert.equal(Object.prototype.hasOwnProperty.call(inputs, 'noProgress'), false, 'a non-final lane keeps the two-key shape');
});

test("T7 no-progress IS evaluated for a 'final2' lane (120 active minutes fires)", async (t) => {
  const w = world(t);
  const { deps } = t7Deps(w, { calls: { [LEAD_SESSION]: callsOf(120) }, listLaneSessionIds: () => [LEAD_SESSION] });
  deps.readLaneMarker = async () => ({ reviewPolicy: 'final2' });
  const inputs = await trialEscalationInputs({ ticketId: TICKET }, deps);

  assert.notEqual(inputs.noProgress, null, 'a final2 lane is a final-policy lane for T7');
  assert.equal(inputs.noProgress.fire, true);
});

// ===================================================================================================
// T8 — a lane whose marker level was RAISED to L3 by a protected path
// is taken over by the Opus TL default, exactly like T7: the SAME park+fork+relaunch path, and the
// SAME SILENT refusal once the lane already runs Opus.
//
// RAISED, NOT MERELY L3. A lane CREATED at L3 already got its native lead at create
// (`placeL3Lead`), which may be a top-ranked native model that is NOT the harness's TL default —
// T8 must not switch it. So T8 needs `reviewLevel === 'L3'` AND `raisedFrom`, the key only the RAISE
// writers set. The created-L3 cases below are the ones that pin the distinction.
// ===================================================================================================

const RAISED_BY = Object.freeze(['lib/landing/gate.js']);

test('escalationTrigger: a RAISED L3 lane is T8 (`scenario_raised_protected`) with the raising paths', () => {
  const trigger = escalationTrigger({ reviewLevel: 'L3', raisedFrom: 'L0', raisedBy: RAISED_BY });
  assert.equal(trigger.trigger, 'T8');
  assert.deepEqual(trigger.evidence, { reason: 'scenario_raised_protected', raised_by: [...RAISED_BY] });

  // Only L3 is the Opus scenario: L0..L2 (and anything else) are not T8.
  for (const level of ['L0', 'L1', 'L2', undefined, 'nope', 'l3']) {
    assert.equal(
      escalationTrigger({ reviewLevel: level, raisedFrom: 'L0', raisedBy: RAISED_BY }), null, `level ${String(level)}`,
    );
  }
  // …and a missing raisedBy is an empty list, never a throw.
  assert.deepEqual(escalationTrigger({ reviewLevel: 'L3', raisedFrom: 'L0' }).evidence, {
    reason: 'scenario_raised_protected', raised_by: [],
  });
});

test('escalationTrigger: a lane CREATED at L3 (no raisedFrom) is NOT T8', () => {
  // The created-L3 shape: `reviewLevel:'L3'` with NO `raisedFrom` (the create site writes the level; only
  // a RAISE writes `raisedFrom`). T8 must not switch a lead already placed at create time.
  assert.equal(escalationTrigger({ reviewLevel: 'L3', raisedBy: RAISED_BY }), null, 'created L3 -> no T8');
  assert.equal(escalationTrigger({ reviewLevel: 'L3', raisedFrom: '', raisedBy: RAISED_BY }), null, 'blank raisedFrom -> no T8');
  assert.equal(escalationTrigger({ reviewLevel: 'L3', raisedFrom: null, raisedBy: RAISED_BY }), null, 'null raisedFrom -> no T8');
  // …and the SAME input with the raise key present DOES fire, so the gate is `raisedFrom`, not the level.
  assert.equal(escalationTrigger({ reviewLevel: 'L3', raisedFrom: 'L0', raisedBy: RAISED_BY }).trigger, 'T8');
});

test('a RAISED L3 lane on the economy model hands off to the TL default and records T8', async (t) => {
  const w = world(t);
  const lane = getLane(w.db, TICKET);
  const result = await escalateAtBoundary(
    { lane, reports: [], landingJobs: [], reviewLevel: 'L3', raisedFrom: 'L0', raisedBy: RAISED_BY }, w.deps(),
  );

  assert.equal(result.escalated, true);
  assert.equal(result.trigger, 'T8');
  assert.deepEqual(result.evidence, { reason: 'scenario_raised_protected', raised_by: [...RAISED_BY] });
  assert.equal(w.switched.length, 1, 'exactly ONE switch request');
  assert.equal(w.switched[0].model, TL_MODEL, 'to the TL staffing default (the Opus lead)');
  assert.equal(getLane(w.db, TICKET).modelChoice.source, 'escalation', 'the lane row records the takeover');
  assert.equal(w.events.length, 1, 'the EM sees one lane.stage event');
  assert.equal(w.events[0].payload.trigger, 'T8');
});

test('a lane CREATED at L3 on a NON-TL lead is left alone', async (t) => {
  // The lane runs a native lead that is not the TL default (placed at create). No `raisedFrom`,
  // so T8 is not a verdict at all: no switch, no event, no error.
  const w = world(t);
  const result = await escalateAtBoundary(
    { lane: getLane(w.db, TICKET), reports: [], landingJobs: [], reviewLevel: 'L3', raisedBy: RAISED_BY }, w.deps(),
  );

  assert.equal(result.escalated, false);
  assert.equal(result.reason, 'no_trigger', 'created L3 is not a T8 verdict');
  assert.equal(w.switched.length, 0, 'the create-time lead is never switched by T8');
  assert.equal(countEvents(w), 0);
});

test('a RAISED-L3 verdict on a lane ALREADY on the TL model refuses SILENTLY', async (t) => {
  const w = world(t, { modelChoice: { ...LEAD_CHOICE, tier: 'default', model: TL_MODEL, source: 'rule' } });
  const deps = w.deps();
  delete deps.router; // so a non-silent refusal would actually write a program_events row
  const lane = getLane(w.db, TICKET);

  const result = await escalateAtBoundary(
    { lane, reports: [], landingJobs: [], reviewLevel: 'L3', raisedFrom: 'L0', raisedBy: RAISED_BY }, deps,
  );
  assert.equal(result.escalated, false);
  assert.equal(result.reason, 'escalation_target_same_model');
  assert.equal(result.model, TL_MODEL, 'the lane is already on the TL default');
  assert.equal(w.switched.length, 0, 'never a same-model park+relaunch');
  assert.equal(countEvents(w), 0, 'a T8 refusal on the TL model is silent — no lane.stage row');
});

test('trialEscalationInputs feeds reviewLevel/raisedFrom/raisedBy for a RAISED lane', async (t) => {
  const w = world(t);
  // reviewPolicy 'none' with a RAISE (the raise writes `reviewPolicy:'final'`, but a marker hand-set to
  // 'none' must still carry its level): the LEVEL + the raise keys, not the policy, are what reach T8.
  const deps = {
    ...w.deps(),
    readLaneMarker: async () => ({ reviewPolicy: 'none', reviewLevel: 'L3', raisedFrom: 'L0', raisedBy: RAISED_BY }),
  };
  const inputs = await trialEscalationInputs({ ticketId: TICKET }, deps);

  assert.equal(inputs.reviewLevel, 'L3');
  assert.equal(inputs.raisedFrom, 'L0', 'a RAISED lane carries raisedFrom through the reader');
  assert.deepEqual(inputs.raisedBy, [...RAISED_BY]);
  assert.deepEqual(inputs.checkpointReviews, [], 'a non-final lane reads no reviews');
  assert.equal(Object.prototype.hasOwnProperty.call(inputs, 'noProgress'), false, 'and no T7 verdict');
});

test('trialEscalationInputs drops raisedFrom for a lane CREATED at L3', async (t) => {
  const w = world(t);
  const deps = { ...w.deps(), readLaneMarker: async () => ({ reviewPolicy: 'none', reviewLevel: 'L3' }) };
  const inputs = await trialEscalationInputs({ ticketId: TICKET }, deps);

  assert.equal(inputs.reviewLevel, 'L3');
  assert.equal(Object.prototype.hasOwnProperty.call(inputs, 'raisedFrom'), false, 'no raise key on a created lane');
  assert.equal(escalationTrigger(inputs), null, 'so T8 cannot fire for it');
});

test('end to end — a RAISED level-marked lane reaches T8 through the REAL reader and boundary', async (t) => {
  const w = world(t);
  const deps = {
    ...w.deps(),
    readLaneMarker: async () => ({ reviewPolicy: 'none', reviewLevel: 'L3', raisedFrom: 'L0', raisedBy: RAISED_BY }),
  };
  const inputs = await trialEscalationInputs({ ticketId: TICKET }, deps);
  const result = await escalateAtBoundary(
    { lane: getLane(w.db, TICKET), reports: [], landingJobs: [], ...inputs }, deps,
  );

  assert.equal(result.escalated, true);
  assert.equal(result.trigger, 'T8');
  assert.equal(w.switched.length, 1);
  assert.equal(w.switched[0].model, TL_MODEL);
});

// ===================================================================================================
// META-TEST:
// the REAL create-written marker, raised by the REAL script,
// read by the REAL reader, then T8. Nothing below re-spells a production rule.
//
// WHY HERE, AND NOT WHERE THE SCRIPT'S OWN CASES LIVE (tests/checkpoint-receipt-check.test.js): a root
// `tests/**` file may not reach a CTM module. A literal `./lib/…`
// fails tools/layout-literal-lint.js (the tools -> memda-oss export moves the project to packages/ctm/),
// the `tooling/core-path/index.js#corePath` seam fails the oss-isolation ratchet (`tooling/**` is
// personal and is never exported, so the require crosses destinations), and a computed
// `projectDirs()`-based specifier is an undeclared dynamic require (tests/dynamic-requires.json). A CTM
// test needs no seam at all: `../../../tools/review-level-check.js` is oss -> oss and spells no layout name.
//
// THE SCRIPT RUNS IN-PROCESS. tools/classify-test-tier.js classifies a file from its OWN text, so an
// `execFileSync` here would read as a child-process signal and move this whole file off the unit tier
// (tools/tier-placement-lint.js). `main([worktree], io)` is the same entry tools/pre-commit-hook.sh invokes
// as `node tools/review-level-check.js <worktree>` — only the two output streams are injected.
// ===================================================================================================

/** The marker request lib/program/lane-workspace.js#prepareLaneWorkspace builds from the level record. */
function markerRequestFrom(record, ticketId, overrides = {}) {
  return {
    programId: 'prog_meta', ticketId, branch: 'lane-meta',
    workType: record.workType, reviewLevel: record.level, allowedWrites: record.allowedWrites,
    // The create-time protected list rides the request onto the marker.
    protectedGlobs: record.protectedGlobs,
    reviewPolicy: record.reviewPolicy, ...overrides,
  };
}

test('meta-test: the REAL create marker, raised to L3 by the REAL script, reaches T8 through the REAL reader', async (t) => {
  const w = world(t);
  const repo = w.repo;
  const git = gitIn(repo.dir);
  // A program lane is never marked on main/master (lib/program/lane-marker.js refuses it): the lane
  // commits on its own branch, forked off the fixture's initial commit.
  git('checkout', '-q', '-b', 'lane-meta');

  // (1) the lane is CREATED by the real create-time rule: an economy-led design_doc lane -> L0 / 'none'.
  const record = decideLaneReviewLevel({
    args: { work_type: 'design_doc' }, modelTier: 'economy', scopePaths: ['docs/design.html'],
  });
  assert.equal(record.level, 'L0', 'the create rule starts the lane at L0');
  assert.equal(record.reviewPolicy, 'none');
  const written = await writeLaneMarker({ worktreePath: repo.dir, ...markerRequestFrom(record, TICKET) });
  assert.equal(written.marker.reviewLevel, 'L0');
  assert.equal(written.marker.workType, 'design_doc');

  // (2) the lane commits a PROTECTED path, and the script tools/pre-commit-hook.sh calls classifies the
  //     lane's own diff — here through its real `main`, with only the output stream captured.
  fs.mkdirSync(path.join(repo.dir, 'lib', 'landing'), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, 'lib', 'landing', 'x.js'), '// landing\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'lane writes a protected path');
  const out = [];
  const err = [];
  const status = reviewLevelCheck.main([repo.dir], {
    stdout: { write: (chunk) => { out.push(String(chunk)); return true; } },
    stderr: { write: (chunk) => { err.push(String(chunk)); return true; } },
  });
  assert.equal(status, 0, err.join(''));
  assert.match(out.join(''), /^\[review-level\] raised L0 -> L3 by 1 path\(s\): lib\/landing\/x\.js\n$/);

  // (3) the marker on disk is the raise: L3, the final-review policy ('final', NOT levelToPolicy's Opus-lead
  //     'none'), and `raisedFrom` — the key that tells T8 this lane was RAISED rather than created L3.
  const markerPath = path.join(repo.dir, '.git', 'ctm-program-lane.json');
  const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  assert.equal(marker.reviewLevel, 'L3');
  assert.equal(marker.reviewPolicy, 'final');
  assert.equal(marker.raisedFrom, 'L0');
  assert.deepEqual(marker.raisedBy, ['lib/landing/x.js']);
  assert.equal(marker.workType, 'design_doc', 'the create-time keys survive the raise');

  // (4) the REAL escalation reader over that on-disk marker and the lane's REAL store row, then the REAL
  //     trigger -> T8. No git/read-pool seam is injected, so T7's no-progress verdict is `null`
  //     and T8 is the verdict — exactly the boundary the report path runs.
  const inputs = await finalPolicyInputs(TICKET, {
    db: w.db,
    readLaneMarker,                       // the production fs reader, not a stub
    listFinalReviews: () => [],
    readFixRequests: async () => [],
  });
  assert.equal(inputs.reviewLevel, 'L3');
  assert.equal(inputs.raisedFrom, 'L0');
  assert.deepEqual(inputs.raisedBy, ['lib/landing/x.js']);
  assert.deepEqual(escalationTrigger(inputs), {
    trigger: 'T8',
    evidence: { reason: 'scenario_raised_protected', raised_by: ['lib/landing/x.js'] },
  });
});

// ===================================================================================================
// The commit hook AND the land gate match the SAME protected list the create-time rule
// used. A path only the CHARTER (here) or a policy `deny_paths` override protects is L3 at create, so a
// lane that DRIFTS onto it after creation must be raised at both later boundaries. Before the fix both
// boundaries passed the built-in DENY_PATHS alone, so this drifted path raised NOTHING.
// ===================================================================================================

// The fixtures below pin a path under the CTM PROJECT, resolved rather than spelled (the tools ->
// memda-oss export renames `packages/ctm/` -> `packages/ctm/`, and a literal would fail
// tools/layout-literal-lint.js). The git repo is a throwaway, so these paths need only be consistent.
const CTM_DIR = projectDirs().ctm;
/** A glob the fixture protects through the CHARTER only — never present in DENY_PATHS. */
const CHARTER_GLOB = `${CTM_DIR}/lib/secret-area/**`;
/** A repo-relative path the CHARTER_GLOB above matches (and DENY_PATHS does not). */
const CHARTER_PATH = `${CTM_DIR}/lib/secret-area/a.js`;
/** The lane's declared scope: an ordinary path that hits no protected glob, so the lane starts at L1. */
const ORDINARY_PATH = `${CTM_DIR}/lib/ordinary/thing.js`;

/** Stage + commit a set of repo-relative files onto the fixture's current lane branch. */
function commitPaths(repo, paths, message) {
  for (const rel of paths) {
    const abs = path.join(repo.dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, `// ${rel}\n`);
  }
  gitIn(repo.dir)('add', '-A');
  gitIn(repo.dir)('commit', '-q', '-m', message);
}

/** Run the REAL commit-time script (`main`) with its two streams captured. */
function runCommitCheck(worktree) {
  const out = [];
  const err = [];
  const status = reviewLevelCheck.main([worktree], {
    stdout: { write: (chunk) => { out.push(String(chunk)); return true; } },
    stderr: { write: (chunk) => { err.push(String(chunk)); return true; } },
  });
  return { status, out: out.join(''), err: err.join('') };
}

test('a CHARTER-protected path is L1 at create and RAISED to L3 at commit by the REAL script', async (t) => {
  const w = world(t);
  const repo = w.repo;
  gitIn(repo.dir)('checkout', '-q', '-b', 'lane-charter');

  // (1) CREATED by the real rule: a bugfix lane whose declared scope never touches the charter glob, so
  //     it starts at L1 — but the record still carries the charter glob as its protected list.
  const record = decideLaneReviewLevel({
    args: { work_type: 'bugfix' }, modelTier: 'economy', scopePaths: [ORDINARY_PATH],
    protectedPaths: [CHARTER_GLOB],
  });
  assert.equal(record.level, 'L1', 'the declared scope hits no protected glob');
  assert.equal(record.protectedGlobs.includes(CHARTER_GLOB), true, 'the create record carries the charter glob');

  const written = await writeLaneMarker({ worktreePath: repo.dir, ...markerRequestFrom(record, TICKET) });
  assert.equal(written.marker.reviewLevel, 'L1');
  assert.equal(written.marker.protectedGlobs.includes(CHARTER_GLOB), true, 'the marker carries the charter glob');

  // (2) the lane DRIFTS onto the charter-protected path — outside its declared scope.
  commitPaths(repo, [CHARTER_PATH], 'lane drifts onto a charter-protected path');

  const { status, out, err } = runCommitCheck(repo.dir);
  assert.equal(status, 0, `the commit is never refused (${err})`);
  assert.equal(err, '', 'no warning line');
  assert.match(out, /^\[review-level\] raised L1 -> L3 by 1 path\(s\): packages\/ctm\/lib\/secret-area\/a\.js\n$/);

  const marker = JSON.parse(fs.readFileSync(path.join(repo.dir, '.git', 'ctm-program-lane.json'), 'utf8'));
  assert.equal(marker.reviewLevel, 'L3');
});

test('the same marker + diff is RAISED to L3 at land submit (applyLevelRaise)', async (t) => {
  const w = world(t);
  const repo = w.repo;
  gitIn(repo.dir)('checkout', '-q', '-b', 'lane-submit-charter');

  const record = decideLaneReviewLevel({
    args: { work_type: 'bugfix' }, modelTier: 'economy', scopePaths: [ORDINARY_PATH],
    protectedPaths: [CHARTER_GLOB],
  });
  await writeLaneMarker({ worktreePath: repo.dir, ...markerRequestFrom(record, TICKET) });
  commitPaths(repo, [CHARTER_PATH], 'lane drifts onto a charter-protected path');
  const tip = gitIn(repo.dir)('rev-parse', 'HEAD').trim();

  // The REAL gate (production deps: the fs marker reader + the sync git runner), then `applyLevelRaise`
  // inside it re-classifies the lane's own diff against `effectiveProtectedGlobs(marker)`.
  let refusal = null;
  try {
    finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {});
  } catch (error) {
    refusal = error;
  }
  assert.ok(refusal, 'an unreviewed raised lane is refused — never admitted');
  assert.equal(refusal.code, 'review_level_raised', 'the raise — not a plain missing review — is the refusal');
  assert.equal(refusal.raised_to, 'L3');
  assert.equal(refusal.raised_from, 'L1');
  assert.deepEqual(refusal.raised_by, [CHARTER_PATH]);

  // The marker on disk is the raise, so the gate and the hook agree.
  const marker = JSON.parse(fs.readFileSync(path.join(repo.dir, '.git', 'ctm-program-lane.json'), 'utf8'));
  assert.equal(marker.reviewLevel, 'L3');
  assert.equal(marker.reviewPolicy, 'final');
});

test('an OLD marker with no protectedGlobs raises on a DENY_PATHS path — no throw, no warning line', async (t) => {
  const w = world(t);
  const repo = w.repo;
  gitIn(repo.dir)('checkout', '-q', '-b', 'lane-old-marker');
  // A marker written BEFORE this change: the level block, no protectedGlobs key.
  await writeLaneMarker({
    worktreePath: repo.dir, programId: 'prog_meta', ticketId: TICKET, branch: 'lane-old-marker',
    reviewPolicy: 'final', workType: 'bugfix', reviewLevel: 'L1', allowedWrites: [ORDINARY_PATH],
  });
  const onDisk = JSON.parse(fs.readFileSync(path.join(repo.dir, '.git', 'ctm-program-lane.json'), 'utf8'));
  assert.equal('protectedGlobs' in onDisk, false, 'an old marker really has no protectedGlobs key');

  commitPaths(repo, ['lib/landing/x.js'], 'protected path');
  const { status, out, err } = runCommitCheck(repo.dir);
  assert.equal(status, 0, 'never refused');
  assert.equal(err, '', 'no warning line for an old marker');
  assert.match(out, /raised L1 -> L3/, 'a DENY_PATHS path still raises');

  const marker = JSON.parse(fs.readFileSync(path.join(repo.dir, '.git', 'ctm-program-lane.json'), 'utf8'));
  assert.equal(marker.reviewLevel, 'L3');
});

test('an OLD marker with no protectedGlobs does NOT raise on a charter-only path (DENY_PATHS only)', async (t) => {
  const w = world(t);
  const repo = w.repo;
  gitIn(repo.dir)('checkout', '-q', '-b', 'lane-old-marker-2');
  await writeLaneMarker({
    worktreePath: repo.dir, programId: 'prog_meta', ticketId: TICKET, branch: 'lane-old-marker-2',
    reviewPolicy: 'none', workType: 'bugfix', reviewLevel: 'L1', allowedWrites: [CHARTER_PATH],
  });

  commitPaths(repo, [CHARTER_PATH], 'charter path, but the marker carries no list');
  const { status, out, err } = runCommitCheck(repo.dir);
  assert.equal(status, 0, 'never refused');
  assert.equal(err, '', 'no warning line');
  assert.equal(out, '', 'no raise: nothing in DENY_PATHS matches the charter path');

  const marker = JSON.parse(fs.readFileSync(path.join(repo.dir, '.git', 'ctm-program-lane.json'), 'utf8'));
  assert.equal(marker.reviewLevel, 'L1', 'an old marker keeps the DENY_PATHS-only behaviour');
});

test('a marker with NO level keeps the two-key shape — T8 cannot fire', async (t) => {
  const w = world(t);
  const deps = { ...w.deps(), readLaneMarker: async () => ({ reviewPolicy: 'none' }) };
  const inputs = await trialEscalationInputs({ ticketId: TICKET }, deps);

  assert.equal(Object.prototype.hasOwnProperty.call(inputs, 'reviewLevel'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(inputs, 'raisedFrom'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(inputs, 'raisedBy'), false);
  assert.equal(escalationTrigger({ reviewLevel: inputs.reviewLevel, raisedBy: inputs.raisedBy }), null);
});

test('a level-carrying marker for a FINAL lane keeps T4/T7 AND gains the level keys', async (t) => {
  const w = world(t);
  // The T7 reader seams (a firing no-progress verdict) so the assertion below proves the FINAL-lane
  // shape is untouched by the level keys riding along.
  const { deps } = t7Deps(w, { calls: { [LEAD_SESSION]: callsOf(120) }, listLaneSessionIds: () => [LEAD_SESSION] });
  deps.readLaneMarker = async () => ({ reviewPolicy: 'final', reviewLevel: 'L1', raisedFrom: 'L0', raisedBy: ['lib/foo.js'] });
  const inputs = await trialEscalationInputs({ ticketId: TICKET }, deps);

  assert.equal(inputs.reviewLevel, 'L1', 'the level rides along');
  assert.equal(inputs.raisedFrom, 'L0', 'and the raise key with it');
  assert.deepEqual(inputs.raisedBy, ['lib/foo.js']);
  assert.notEqual(inputs.noProgress, null, 'a final lane still gets its T7 verdict');
  // L1 is not the Opus scenario, so the level alone never escalates.
  assert.equal(escalationTrigger({ reviewLevel: inputs.reviewLevel, raisedBy: inputs.raisedBy }), null);
});

// ===================================================================================================
// The raise is ANNOUNCED to the lane once, at the next report boundary, and
// only once — a marker already carrying `raisedNotifiedAt === raisedAt` is not announced again. The real
// `readLaneMarker`/`patchLaneMarker` run against the throwaway repo's git dir, so this is the production
// path (no fs spy): the notice is recorded through the SAME writer the raise itself uses.
// ===================================================================================================

/** A realistic level-managed marker on disk, at `<repo>/.git/ctm-program-lane.json`. */
function writeLevelMarker(w, overrides = {}) {
  const markerPath = path.join(w.repo.dir, '.git', 'ctm-program-lane.json');
  fs.writeFileSync(markerPath, `${JSON.stringify({
    version: 1, programId: w.programId, ticketId: TICKET, branch: 'lane/escalation', atMs: 0,
    reviewPolicy: 'final', workType: 'code_change', reviewLevel: 'L1',
    raisedFrom: 'L0', raisedAt: AT, raisedBy: ['lib/landing/gate.js', 'lib/program/report.js'],
    ...overrides,
  }, null, 2)}\n`, 'utf8');
  return markerPath;
}

/** The lane object `notifyRaiseOnce` reads: placement path, ticket, program and the delivery session. */
function raiseLane(w) {
  return {
    programId: w.programId, ticketId: TICKET, ctmSessionId: LEAD_SESSION,
    placement: { workspace: { kind: 'git', path: w.repo.dir, branch: 'lane/escalation' } },
  };
}

test('raise notice: the lane is told ONCE per raise — a second boundary stays silent', async (t) => {
  const w = world(t);
  writeLevelMarker(w);
  const deps = { mutate: w.programStore.mutate, router: { enqueue: async (event) => { w.events.push(event); return { ok: true }; } } };

  const first = await notifyRaiseOnce(deps, raiseLane(w), AT);
  assert.equal(first, true, 'the first boundary announces the raise');
  assert.equal(w.events.length, 1, 'exactly one lane.message');
  assert.equal(w.events[0].kind, 'lane.message');
  assert.equal(w.events[0].target, LEAD_SESSION);
  assert.match(w.events[0].payload.text, /L1/, 'names the level it rose to');
  assert.match(w.events[0].payload.text, /L0/, 'and the level it rose from');
  assert.match(w.events[0].payload.text, /lib\/landing\/gate\.js/, 'and the first raising path');

  // The notice is recorded, so the NEXT report boundary re-derives the same raise and stays silent.
  const marker = JSON.parse(fs.readFileSync(path.join(w.repo.dir, '.git', 'ctm-program-lane.json'), 'utf8'));
  assert.equal(marker.raisedNotifiedAt, AT, 'raisedNotifiedAt is written through the marker writer');
  const second = await notifyRaiseOnce(deps, raiseLane(w), AT);
  assert.equal(second, false, 'a second boundary is a no-op');
  assert.equal(w.events.length, 1, 'and sends no second message');
});

test('raise notice: a NEW raise re-arms the notice (raisedAt moved on)', async (t) => {
  const w = world(t);
  writeLevelMarker(w, { raisedAt: AT, raisedNotifiedAt: AT });
  // A later raise patches a NEW raisedAt — the marker already carries the older notice, so this one fires.
  writeLevelMarker(w, { raisedAt: '2026-11-27T06:00:00.000Z', raisedNotifiedAt: AT });
  const deps = { mutate: w.programStore.mutate, router: { enqueue: async (event) => { w.events.push(event); return { ok: true }; } } };

  assert.equal(await notifyRaiseOnce(deps, raiseLane(w), AT), true, 'the newer raise is announced');
  assert.equal(w.events.length, 1);
  const marker = JSON.parse(fs.readFileSync(path.join(w.repo.dir, '.git', 'ctm-program-lane.json'), 'utf8'));
  assert.equal(marker.raisedNotifiedAt, '2026-11-27T06:00:00.000Z', 'the notice tracks the newest raise');
});

test('raise notice: a marker with no raise is silent, and a non-raised lane writes nothing', async (t) => {
  const w = world(t);
  writeLevelMarker(w, { raisedFrom: undefined, raisedAt: undefined, raisedBy: undefined });
  const deps = { mutate: w.programStore.mutate, router: { enqueue: async (event) => { w.events.push(event); return { ok: true }; } } };

  assert.equal(await notifyRaiseOnce(deps, raiseLane(w), AT), false, 'no raisedAt — not a raised lane');
  assert.equal(w.events.length, 0);
});

test('raise notice: without a router the notice is a durable program_events row (mutate fallback)', async (t) => {
  const w = world(t);
  writeLevelMarker(w);
  const deps = { mutate: w.programStore.mutate }; // no router — the boundary this lane reports through

  assert.equal(await notifyRaiseOnce(deps, raiseLane(w), AT), true);
  const rows = w.db.prepare("SELECT kind, target_ctm_session_id AS target, payload_json AS payload FROM program_events").all();
  assert.equal(rows.length, 1, 'one durable event row');
  assert.equal(rows[0].kind, 'lane.message');
  assert.equal(rows[0].target, LEAD_SESSION);
  assert.match(JSON.parse(rows[0].payload).text, /L1/);
});

// (fresh takeover): lives here, not in tests/fresh-takeover.test.js, because this
// file already loads lib/api/programs; a new test file reaching it tips test-reach hubFilesOver25Pct.
test('the production settle deps carry the staffing the RELAUNCH resolves the strong model through', async () => {
  const getSetting = (key, def) => (key === 'staffing_defaults' ? TL_STAFFING : def);
  programsApi.configure({ getSetting, setSetting: () => {}, listModelOptions: async () => [] });

  const captured = [];
  const originalApply = escalationModule.applyReportBoundary;
  // Spy on the module property the registered closure reaches through `require(...)` at call time.
  escalationModule.applyReportBoundary = (input, deps) => { captured.push({ input, deps }); return { escalated: false }; };
  // Capture the boundary init/01.js registered at load (the call returns the PREVIOUS one, then clears it).
  const production = configureFinalReviewEscalation(null);
  try {
    assert.equal(typeof production, 'function', 'init/01.js registered a production escalation boundary');
    await production({ ticketId: TICKET, verdict: 'request_changes' }, { db: {}, staffingDeps: {} });
  } finally {
    escalationModule.applyReportBoundary = originalApply;
    configureFinalReviewEscalation(production); // restore the production boundary
  }

  assert.equal(captured.length, 1, 'the registered boundary called applyReportBoundary once');
  const deps = captured[0].deps;
  assert.equal(typeof deps.resolveStaffing, 'function', 'the boundary carries what resolveForRelaunch resolves with');
  assert.equal(typeof deps.staffingDeps.getSetting, 'function', 'and the server staffing deps');
  assert.equal(deps.staffingDeps.getSetting, getSetting, 'the server staffingDeps WIN over the settle\'s {}');
  // The RELAUNCH resolves the strong model through exactly these deps.
  const resolved = await deps.resolveStaffing('tl', 'claude-code', deps.staffingDeps);
  assert.equal(resolved.model, TL_MODEL, 'the relaunch resolves the TL staffing default');
});

/* ------------------------------------------------------------------ *
 * fair-compare `--force-t4` (bin/lib/fair-compare/force-t4.js): the DL lane's
 * PHANTOM T4 seed. The REAL T4 detector + the review DOOR.
 *
 * Folded in here — not a new test file — because both exercises drive the SAME
 * `escalationTrigger` and the SAME `requestFinalReview` door this file already
 * requires, so neither ratchet (file count, import reach) moves. Fixture names
 * are `ft4`-prefixed so they cannot collide with this file's own `memoryDb`,
 * `TICKET`, `AT`, `H1`/`H2` or `world`. */

const FT4_TICKET = 'ticket-force-t4';
const FT4_AT = '2026-11-29T00:00:00.000Z';
const FT4_NOW_MS = Date.parse(FT4_AT);
const FT4_HEAD1 = 'a'.repeat(40);
const FT4_HEAD2 = 'b'.repeat(40);
const FT4_MERGE_BASE = 'd'.repeat(40);
const FT4_DIFF = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+hi\n';

/** An in-memory handle carrying the REAL final-review schema (the seed writes raw rows). */
function ft4Db() { const db = memoryDb(); db.exec(LANE_FINAL_REVIEWS_DDL); return db; }

function ft4RawRows(db) { return db.prepare('SELECT * FROM lane_final_reviews WHERE ticket_id = ?').all(FT4_TICKET); }

/** A real settled `done` review row, written through the REAL store write ops. */
function ft4InsertRealReview(store, { id, head, verdict, round }) {
  const requestedAt = new Date(FT4_NOW_MS).toISOString();
  const settledAt = new Date(FT4_NOW_MS + 1000).toISOString();
  store.mutate('insertFinalReview', {
    id, ticketId: FT4_TICKET, reviewerSlot: 1, round, head, mergeBase: FT4_MERGE_BASE, patchId: null,
    leadModel: 'lead-model', workerCtmSessionId: null, workerGeneration: null, reviewerMode: 'fresh',
    reviewerReason: 'fixture', reviewerModel: 'review-model', reviewerRoute: 'review-route',
    state: 'requested', verdict: null, confidence: null, findingsCount: null, invalidReason: null,
    escalatedTrigger: null, requestedAt, settledAt: null,
  });
  store.mutate('settleFinalReviewRow', {
    id, state: 'done', verdict, confidence: null, findingsCount: null, invalidReason: null,
    escalatedTrigger: null, settledAt, workerCtmSessionId: null,
  });
  return id;
}

/** The product read the T4 trigger uses: `listFinalReviews(...)` filtered to settled rows. */
function ft4CheckpointReviews(db) { return listFinalReviews(db, FT4_TICKET).filter((row) => row.state === 'done'); }

/** The seed's own write path — the phantom row, at an ANCESTOR head, never the review head. */
function ft4Seed(db) {
  return seedForcedRequestChanges({ db, ticketId: FT4_TICKET, head: FT4_MERGE_BASE, reviewHead: FT4_HEAD1, now: () => FT4_NOW_MS });
}

test('force-t4: the seed + ONE real request_changes round trips the REAL T4 detector', () => {
  const db = ft4Db();
  const store = createLaneReviewStore({ getCoreDb: () => db });
  assert.equal(ft4Seed(db).seeded, true);
  ft4InsertRealReview(store, { id: 'frv_real_rc', head: FT4_HEAD1, verdict: 'request_changes', round: 2 });

  const reviews = ft4CheckpointReviews(db);
  assert.deepEqual(reviews.map((r) => r.verdict), ['request_changes', 'request_changes'], 'newest first');
  const trigger = escalationTrigger({ checkpointReviews: reviews });
  assert.ok(trigger, 'T4 fired');
  assert.equal(trigger.trigger, 'T4');
});

test('force-t4: the seed + a real approve round is NOT T4 (the streak breaks)', () => {
  const db = ft4Db();
  const store = createLaneReviewStore({ getCoreDb: () => db });
  ft4Seed(db);
  ft4InsertRealReview(store, { id: 'frv_real_ok', head: FT4_HEAD1, verdict: 'approve', round: 2 });
  assert.equal(escalationTrigger({ checkpointReviews: ft4CheckpointReviews(db) }), null);
});

test('force-t4: the seed ALONE is not T4 (one settled row is not a streak)', () => {
  const db = ft4Db();
  ft4Seed(db);
  assert.equal(escalationTrigger({ checkpointReviews: ft4CheckpointReviews(db) }), null);
});

/** A fake git runner for the review DOOR: argv only, `{ok, stdout, stderr, status}`, head mutable. */
function ft4FakeGit(head = FT4_HEAD1) {
  const state = { head };
  const git = async (cwd, args) => {
    const key = args.join(' ');
    if (key === 'diff --cached --quiet' || key === 'diff --quiet') return { ok: true, stdout: '', stderr: '', status: 0 };
    if (key === 'rev-parse HEAD') return { ok: true, stdout: `${state.head}\n`, stderr: '', status: 0 };
    if (args[0] === 'merge-base') return { ok: true, stdout: `${FT4_MERGE_BASE}\n`, stderr: '', status: 0 };
    if (args[0] === 'diff') return { ok: true, stdout: FT4_DIFF, stderr: '', status: 0 };
    if (args[0] === 'patch-id') return { ok: true, stdout: 'deadbeefdeadbeef000000000000000000000000 0\n', stderr: '', status: 0 };
    return { ok: false, stdout: '', stderr: '', status: 1 };
  };
  git.state = state;
  return git;
}

/** A review-DOOR world: a temp cwd, the REAL store, and the launch/resume/staffing seams injected. */
function ft4DoorWorld(t, git) {
  const db = ft4Db();
  const store = createLaneReviewStore({ getCoreDb: () => db });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-force-t4-door-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const lane = {
    ticketId: FT4_TICKET, slug: 'lane-force-t4', title: 'Lane', laneClass: 'implementation',
    scopeMd: 'do the thing', harness: 'claude-code', modelChoice: { model: 'lead-model' },
    placement: { workspace: { path: cwd } }, doneCriteriaMd: '',
  };
  let seq = 0;
  const deps = {
    db,
    laneReviewStoreMutate: (op, args) => store.mutate(op, args),
    git,
    now: () => FT4_AT,
    newReviewId: () => `frv_${String((seq += 1)).padStart(6, '0')}`,
    readLaneBySession: () => lane,
    readLaneMarker: async () => ({ reviewPolicy: 'final' }),
    readLaneCriteria: () => [],
    resolveStaffing: async () => ({ model: 'review-model', route: 'review-route' }),
    createWorkerSession: async () => ({ ctm_session_id: `rev-${String((seq += 1))}`, generation: 1 }),
    warmEnabled: true,
  };
  return { db, store, deps };
}

test('force-t4: the seed is NOT reused (a reviewer launches FRESH), then the next head picks WARM', async (t) => {
  const git = ft4FakeGit();
  const { db, store, deps } = ft4DoorWorld(t, git);

  // The launch/resume seams: a launched reviewer records a resumable worker row; the resume is observed.
  const workerRows = new Map();
  const launched = [];
  const resumes = [];
  deps.createWorkerSession = async () => {
    const id = `rev-${launched.length + 1}`;
    launched.push(id);
    workerRows.set(id, { ctm_session_id: id, terminal_at: FT4_AT, terminal_status: 'completed', agent: 'claude' });
    return { ctm_session_id: id, generation: 1 };
  };
  deps.getWorkerSession = (id) => workerRows.get(id) || null;
  deps.readNewestCall = async ({ ctmSessionId }) => ({ ctmSessionId, ts: FT4_NOW_MS - 1000 });
  deps.resumeWorkerSession = async (id, args) => { resumes.push({ id, args }); return { accepted: true, generation: 2 }; };

  // The seed sits at the MERGE BASE (an ancestor), NEVER at the review head: at the review head
  // would REUSE a settled `done` row and launch no reviewer at all (the defect this module avoids).
  const seeded = ft4Seed(db);
  assert.equal(seeded.seeded, true);

  // (a) the first real review at HEAD1 is NOT reused — a real reviewer IS launched, at round 2.
  const r1 = await requestFinalReview({ callerCtmSessionId: 'sess-lead' }, deps);
  assert.equal(r1.ok, true);
  assert.notEqual(r1.reused, true, 'the seed (a different head) is not reused');
  assert.notEqual(r1.review_id, seeded.reviewId, 'a NEW review row was opened');
  assert.equal(r1.round, 2, 'the ancestor seed shifts the first real round to 2');
  assert.equal(launched.length, 1, 'a reviewer was launched');
  assert.equal(r1.worker_ctm_session_id, 'rev-1');
  // (b) the pick is FRESH — the seed row carries no worker to resume.
  assert.equal(r1.reviewer.mode, 'fresh');
  assert.equal(r1.reviewer.reason, 'no_prior');

  // Settle round 2 as a real request_changes so it becomes the newest resumable prior.
  store.mutate('settleFinalReviewRow', {
    id: r1.review_id, state: 'done', verdict: 'request_changes', confidence: null, findingsCount: null,
    invalidReason: null, escalatedTrigger: null, settledAt: new Date(FT4_NOW_MS + 2000).toISOString(),
    workerCtmSessionId: 'rev-1',
  });

  // (c) a second real review at a NEW head resumes the FIRST reviewer (warm), at round 3.
  git.state.head = FT4_HEAD2;
  const r2 = await requestFinalReview({ callerCtmSessionId: 'sess-lead' }, deps);
  assert.equal(r2.ok, true);
  assert.equal(r2.round, 3, 'the second real head is round 3');
  assert.equal(r2.reviewer.mode, 'warm', 'the warm pick resumes the prior reviewer');
  assert.equal(r2.worker_ctm_session_id, 'rev-1', 'the warm pick reuses the first reviewer id');
  assert.equal(resumes.length, 1, 'exactly one warm resume, no second launch');
  assert.equal(launched.length, 1, 'the warm path launched nothing new');
  assert.deepEqual([r1.round, r2.round], [2, 3], 'the two observed real rounds');
  assert.equal(ft4RawRows(db).length, 3, 'the phantom seed + two real rounds');
  assert.equal(ft4RawRows(db).filter((r) => r.reviewer_reason === FORCED_T4_MARKER).length, 1);
});
