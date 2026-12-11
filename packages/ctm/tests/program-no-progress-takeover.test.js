// @test-inputs: ../lib/program/no-progress-takeover.js ../lib/program/watchdog.js ../lib/program/watchdog-wiring.js ../lib/program/escalation.js ../lib/program/store-read.js ../lib/program/program-ops.js ../lib/program/program-spend.js ../lib/lane-trial/escalation-inputs.js ../lib/lane-review/final-review.js ../lib/lane-review/store.js ../lib/lane-review/constants.js ../lib/storage/program-store.js ../lib/storage/lane-review-store.js

// The TICK-SIDE no-progress takeover and its handoff — lib/program/
// no-progress-takeover.js, the one step the 60 s program watchdog tick calls beside the stall hook.
//
// Everything below drives the REAL module over an in-memory program + lane-review store, with the
// switch, the router, the read pool, git and the lane delivery all INJECTED — so nothing here touches a
// real session, a real usage DB, a port, a child process or a real worktree. The boundary itself is the
// production `applyReportBoundary` (wrapped in a counter), so a passing case proves the module composes
// with the SAME escalation the report route and the stall hook already run.
//
// Tier: unit. Invented ids and invented model names only — no real vendor, route or host appears here.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createLaneReviewStore } = require('../lib/storage/lane-review-store');
const { readFinalReview } = require('../lib/lane-review/store');
const { applyReportBoundary } = require('../lib/program/escalation');
const { getLane } = require('../lib/program/store-read');
const { createWatchdog } = require('../lib/program/watchdog');
const {
  createNoProgressCheck, buildNoProgressHandoff, deliverNoProgressTakeover,
} = require('../lib/program/no-progress-takeover');
// The tick delivers THIS
// text when the boundary answered with a fresh takeover.
const { renderFreshTakeoverHandoff } = require('../lib/lane-review/fresh-takeover');

// ---------------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------------

const AT = '2026-11-27T00:00:00.000Z';
const MINUTE = 60000;
const T0 = Date.parse(AT);                // the lane's created_at — the base instant, and the controlled HEAD
const NOW_MS = T0 + 360 * MINUTE;         // six hours later: the `now` every case runs at
const WINDOW = 120;                       // the default window, injected so no env read happens
const TICKET = 'lane_t7_1';
const LEAD_SESSION = 'sess-t7-lead';
const WORKER_SESSION = 'sess-t7-reviewer';
const TL_MODEL = 'model-opus-tl-default';  // the TL staffing default (the escalation target)
const LEAD_MODEL = 'model-economy-lead';   // the lane's pre-takeover model (the "economy" lead)
const H1 = '1'.repeat(40);
const H2 = '2'.repeat(40);

// The frozen TL staffing row, read through lib/program/staffing.js#readStaffing — the ONE reader the
// guard (`isOnTlModel`) and the resolver share. The target differs from LEAD_MODEL, so the takeover really moves
// the model.
const TL_STAFFING = Object.freeze({
  v: 1, em: {}, tl: { 'claude-code': { model: TL_MODEL, effort: 'high' } }, placement: { prefer_not: [] }, set_by: [],
});

const LEAD_CHOICE = Object.freeze({
  tier: 'economy', model: LEAD_MODEL, route: null, effort: null, reason: 'economy_default', source: 'rule',
});

const OPEN_DBS = [];
test.after(() => { for (const db of OPEN_DBS) db.close(); });

function memoryDb() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  return db;
}

/** `n` calls, one per distinct minute from `fromMs` — `n` ACTIVE minutes for the pure verdict. */
function callsOf(n, fromMs = T0) {
  return Array.from({ length: n }, (_, i) => fromMs + i * MINUTE);
}

/**
 * A real program + one `reviewPolicy:'final'` lane. Its worktree PATH is a plain invented string: every
 * reader below is injected, so nothing resolves it against the filesystem. Returns the spies the
 * cases assert on and a `deps()` factory — one fresh dep set per call, so a case can vary one seam.
 */
function world({ modelChoice = LEAD_CHOICE, laneSessionId = LEAD_SESSION } = {}) {
  const db = memoryDb();
  const programStore = createProgramStore({ getCoreDb: () => db });
  const laneReviewStore = createLaneReviewStore({ getCoreDb: () => db });
  const programId = programStore.mutate('programCreate', {
    slug: 'prog-t7', title: 'Program T7', emCtmSessionId: 'sess-t7-em',
    charterJson: JSON.stringify({ goal_md: 'go' }), createdAt: AT,
  }).id;
  const ticketId = programStore.mutate('programLaneCreate', {
    programId, slug: 'lane-t7', title: 'Lane T7', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'Escalate a stalled lane.', ctmSessionId: laneSessionId, harness: 'claude-code',
    createdAt: AT, ticketId: TICKET, modelChoiceJson: JSON.stringify(modelChoice),
    placementJson: { workspace: { kind: 'git', path: '/tmp/ctm-t7-lane', branch: 'lane/no-progress' } },
  }).ticket_id;
  const calls = { switched: [], deliveries: [], events: [], boundary: [], git: [], poolOps: [] };
  const git = async (cwd, args) => {
    calls.git.push([cwd, ...args]);
    if (args[0] === 'log') return { ok: true, stdout: String(Math.floor(T0 / 1000)), stderr: '', status: 0 };
    if (args[0] === 'rev-parse') return { ok: true, stdout: `${H1}\n`, stderr: '', status: 0 };
    return { ok: false, stdout: '', stderr: '', status: 1 };
  };
  const over = {};
  const deps = () => ({
    db,
    mutate: programStore.mutate,
    // The handoff's own writer op goes through the lane-review store's MUTATE surface, exactly as
    // lib/api/programs/init/01.js binds it (the store's op vocabulary is the only write path).
    laneReviewStoreMutate: (op, args) => laneReviewStore.mutate(op, args),
    git,
    now: () => new Date(NOW_MS).toISOString(),
    staffingDeps: {
      getSetting: (key, def) => (key === 'staffing_defaults' ? TL_STAFFING : def),
      listModelOptions: async () => [],
    },
    switchLeadModel: async (args) => { calls.switched.push(args); return over.switchResult || { ok: true }; },
    // The earlier cases here pin the flag-OFF path — the takeover boundary switches the live
    // lead's model, exactly as before. A case that wants the fresh-takeover path sets `over.freshTakeover`.
    freshTakeover: () => over.freshTakeover === true,
    router: { enqueue: async (event) => { calls.events.push(event); return { ok: true }; } },
    readLandingJob: null,
    // The final-policy seam: an injected marker reader (never the fs), no fix requests, and the
    // read-pool/`getDbPath` pair the active-minute read pages through.
    readLaneMarker: async () => over.marker || { reviewPolicy: 'final' },
    readFixRequests: async () => [],
    isTerminalEscalation: () => false,
    listLaneSessionIds: () => [laneSessionId],
    runReadPoolOp: async (op, payload) => {
      calls.poolOps.push(op);
      if (over.poolFault) throw new Error(over.poolFault);
      const ts = (over.calls || {})[String(payload.ctmSessionId)] || [];
      return { available: true, calls: ts.map((t) => ({ ts: t })), next: null };
    },
    getDbPath: () => '/tmp/ctm-t7-usage-ledger.db',
    usageLimitService: () => ({ list: () => over.limitEpisodes || [] }),
    noProgressActiveMinutes: () => (over.windowMin === undefined ? WINDOW : over.windowMin),
    deliverToLane: async (args) => { calls.deliveries.push(args); return { ok: true }; },
    // The boundary seam: the REAL production boundary, with every call recorded so the "never even
    // asked" is directly assertable.
    apply: (input, d) => { calls.boundary.push(input); return applyReportBoundary(input, d); },
  });
  return { db, programStore, laneReviewStore, programId, ticketId, calls, over, deps };
}

/** A `requested` final-review row, exactly as `requestFinalReview` leaves it. */
function insertRequested(w, { id, round, head, leadModel = LEAD_MODEL, state = 'requested', requestedAt = AT }) {
  w.laneReviewStore.mutate('insertFinalReview', {
    id, ticketId: TICKET, round, head, mergeBase: 'b'.repeat(40), patchId: null,
    leadModel, workerCtmSessionId: WORKER_SESSION, workerGeneration: 1,
    reviewerMode: 'fresh', reviewerReason: 'flag_default', reviewerModel: TL_MODEL, reviewerRoute: 'opencode',
    state, verdict: null, confidence: null, findingsCount: null, invalidReason: null,
    escalatedTrigger: null, requestedAt, settledAt: null,
  });
  return id;
}

/** END the lane the way production writes it (`ended_json`), so `lane.ended` is a truthy record. */
function endLane(w) {
  w.programStore.mutate('programLaneUpdate', {
    ticketId: TICKET, endedJson: JSON.stringify({ at: AT, reason: 'done' }), updatedAt: AT,
  });
}

/** Capture `console.error`/`console.warn` for the duration of `fn`. */
async function capturing(fn, sink) {
  const realError = console.error;
  const realWarn = console.warn;
  console.error = (...args) => sink.push(args.map(String).join(' '));
  console.warn = (...args) => sink.push(args.map(String).join(' '));
  try {
    return await fn();
  } finally {
    console.error = realError;
    console.warn = realWarn;
  }
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

// ===================================================================================================
// A lane that has made no progress for the window escalates ONCE, and delivers ONE handoff
// ===================================================================================================

test('121 active minutes escalates T7 once, delivers ONE handoff, and a second call delivers nothing', async () => {
  const w = world();
  const reports = [{ state: 'progress', summary: 'working', at: AT }];
  // 121 distinct active minutes since the last progress event — one past the 120-minute window.
  w.over.calls = { [LEAD_SESSION]: callsOf(WINDOW + 1) };
  const check = createNoProgressCheck(w.deps());

  const first = await check({ lane: getLane(w.db, TICKET), reports });

  assert.equal(first.escalated, true, 'a lane past the window is due');
  assert.equal(first.trigger, 'T7');
  assert.equal(first.delivered, true, 'the handoff went out');
  // The gate reads the ledger (`noProgressInputOf`), then the boundary re-derives its own inputs — both
  // page through the SAME declared op, and both are async (neither blocks the tick).
  assert.deepEqual([...new Set(w.calls.poolOps)], ['readUsageLedgerCalls'], 'T7 reads only the declared usage-ledger op');
  assert.equal(w.calls.boundary.length, 1, 'the production boundary ran exactly once');
  assert.equal(w.calls.switched.length, 1, 'exactly ONE switch request');
  assert.equal(w.calls.switched[0].model, TL_MODEL, 'to the TL staffing default');
  assert.equal(getLane(w.db, TICKET).modelChoice.source, 'escalation', 'the lane row records the takeover');

  assert.equal(w.calls.deliveries.length, 1, 'exactly ONE CTM lane message');
  const handoff = w.calls.deliveries[0];
  assert.equal(handoff.ticketId, TICKET);
  assert.equal(handoff.kind, 'correction', 'one message of kind correction');
  assert.match(handoff.text, /^\[CTM takeover\]/);
  assert.match(handoff.text, /trigger T7/);
  assert.match(handoff.text, new RegExp(`from ${LEAD_MODEL} to ${TL_MODEL}`));
  // No final-review row exists, so the handoff falls back to the lane branch + its HEAD through the git seam.
  assert.match(handoff.text, /Branch lane\/no-progress at 1{12}/);
  assert.match(handoff.text, /\.ctm-checkpoint\/final-111111111111\.diff/);
  assert.equal(w.calls.git.some(([cwd, verb]) => verb === 'rev-parse'), true, 'the lane HEAD was read');

  // The SECOND call sees the lane the first one left — a lane on the TL model. No second
  // verdict, no second refusal, no second delivery.
  const second = await check({ lane: getLane(w.db, TICKET), reports });
  assert.deepEqual(second, { skipped: 'on_tl_model' });
  assert.equal(w.calls.boundary.length, 1, 'the boundary is not re-run for a post-takeover lane');
  assert.equal(w.calls.deliveries.length, 1, 'still exactly one handoff');
  assert.equal(w.calls.switched.length, 1, 'still exactly one switch');
});

test('a due verdict applied by the boundary as something other than T7 delivers no handoff', async () => {
  const w = world();
  w.over.calls = { [LEAD_SESSION]: callsOf(WINDOW + 1) };
  // Two consecutive failing reports win `escalationTrigger`'s order over the no-progress rule. The boundary reads
  // the reports off the LANE (never from this module's arguments), so they are appended for real.
  for (const [i, state] of [['1', 'failed'], ['2', 'failed']]) {
    w.programStore.mutate('programReportAppend', {
      ticketId: TICKET, ctmSessionId: LEAD_SESSION, state, summary: `report ${i}`, at: new Date(T0 + 30 * MINUTE).toISOString(),
    });
  }
  const check = createNoProgressCheck(w.deps());

  const answer = await check({ lane: getLane(w.db, TICKET), reports: [] });

  assert.equal(answer.escalated, false, 'a non-T7 verdict is not this module\'s handoff');
  assert.equal(answer.reason, 'not_t7');
  assert.equal(answer.trigger, 'T1', 'the trigger that really was applied is reported, not a misleading no_trigger');
  assert.equal(w.calls.boundary.length, 1, 'the boundary DID run — the verdict was simply not T7');
  assert.equal(w.calls.switched.length, 1, 'the boundary\'s own T1 escalation still happened');
  assert.equal(w.calls.deliveries.length, 0, 'the T7 handoff is not sent on a T1 takeover');
});

// ===================================================================================================
// An OPEN exclusion blocks the takeover — and the boundary is never even asked
// ===================================================================================================

test('an OPEN program_questions row means no escalation while it is open', async () => {
  const w = world();
  w.over.calls = { [LEAD_SESSION]: callsOf(WINDOW + 1) };
  w.db.prepare('INSERT INTO program_questions (id, ticket_id, question, default_choice, asked_at, due_at, settled_at) VALUES (?,?,?,?,?,?,NULL)')
    .run('q-open', TICKET, 'which way?', 'a', new Date(T0 + 10 * MINUTE).toISOString(), new Date(T0 + 60 * MINUTE).toISOString());
  const check = createNoProgressCheck(w.deps());

  const answer = await check({ lane: getLane(w.db, TICKET), reports: [] });

  assert.equal(answer.escalated, false, 'E1 (an open EM question) holds T7 open');
  assert.equal(answer.reason, 'no_trigger');
  assert.equal(w.calls.boundary.length, 0, 'a lane that is not due is never re-boundaried');
  assert.equal(w.calls.deliveries.length, 0);
  assert.equal(w.calls.switched.length, 0);
});

test('an OPEN landing job (E3) holds T7 open', async () => {
  const w = world();
  w.over.calls = { [LEAD_SESSION]: callsOf(WINDOW + 1) };
  const reports = [{ state: 'progress', summary: 'working', at: AT, landingJobId: 'job-open' }];
  const deps = Object.assign(w.deps(), {
    readLandingJob: (id) => (id === 'job-open'
      ? { id, state: 'running', timestamps: { queued: new Date(T0 + 10 * MINUTE).toISOString() } }
      : null),
  });
  const check = createNoProgressCheck(deps);

  const answer = await check({ lane: getLane(w.db, TICKET), reports });

  assert.equal(answer.escalated, false);
  assert.equal(w.calls.boundary.length, 0);
});

// ===================================================================================================
// A lane the takeover cannot apply to is never read and never re-boundaried
// ===================================================================================================

test('a NON-final lane reads no git commit and never calls the boundary', async () => {
  const w = world();
  w.over.marker = { reviewPolicy: 'turn' }; // not `final`: the takeover rule is not defined for this lane
  w.over.calls = { [LEAD_SESSION]: callsOf(WINDOW + 1) };
  const check = createNoProgressCheck(w.deps());

  const answer = await check({ lane: getLane(w.db, TICKET), reports: [] });

  assert.equal(answer.escalated, false);
  assert.equal(answer.reason, 'no_trigger');
  assert.equal(w.calls.git.length, 0, 'the marker is read first, so no HEAD reader is ever spawned');
  assert.equal(w.calls.boundary.length, 0);
  assert.equal(w.calls.deliveries.length, 0);
});

test('an ENDED lane reads no git commit and never calls the boundary', async () => {
  const w = world();
  endLane(w);
  w.over.calls = { [LEAD_SESSION]: callsOf(WINDOW + 1) };
  const check = createNoProgressCheck(w.deps());

  const answer = await check({ lane: getLane(w.db, TICKET), reports: [] });

  assert.deepEqual(answer, { skipped: 'no_lane' });
  assert.equal(w.calls.git.length, 0);
  assert.equal(w.calls.boundary.length, 0);
  assert.equal(w.calls.poolOps.length, 0, 'not even the usage ledger is read for an ended lane');
});

test('a lane with no ticket id is skipped without a read', async () => {
  const w = world();
  const check = createNoProgressCheck(w.deps());

  const answer = await check({ lane: { slug: 'lane-t7' }, reports: [] });

  assert.deepEqual(answer, { skipped: 'no_lane' });
  assert.equal(w.calls.boundary.length, 0);
});

test('a lane ALREADY on the TL model is skipped without a git read or a boundary call', async () => {
  const w = world({ modelChoice: { ...LEAD_CHOICE, tier: 'default', model: TL_MODEL, source: 'rule' } });
  w.over.calls = { [LEAD_SESSION]: callsOf(WINDOW + 1) };
  const check = createNoProgressCheck(w.deps());

  const answer = await check({ lane: getLane(w.db, TICKET), reports: [] });

  assert.deepEqual(answer, { skipped: 'on_tl_model' });
  assert.equal(w.calls.git.length, 0, 'a post-takeover lane is not even read');
  assert.equal(w.calls.boundary.length, 0, 'and the silent same-model refusal is never re-raised');
  assert.equal(w.calls.events.length, 0, 'no lane.stage event either');
});

// ===================================================================================================
// The ONE exception to that skip — a FAILED switch must reach the boundary's own retry
// ===================================================================================================

test('a TL-model lane whose recorded choice carries model_switch_failed FALLS THROUGH to the boundary', async () => {
  const w = world({
    modelChoice: {
      ...LEAD_CHOICE, tier: 'default', model: TL_MODEL, source: 'escalation',
      model_switch_failed: { reason: 'relaunch_failed', at: AT, attempts: 1 },
    },
  });
  w.over.calls = { [LEAD_SESSION]: callsOf(WINDOW + 1) };
  const check = createNoProgressCheck(w.deps());

  const answer = await check({ lane: getLane(w.db, TICKET), reports: [] });

  assert.equal(w.calls.boundary.length, 1, 'the boundary ran — and its own retryFailedSwitch owns the retry');
  assert.equal(w.calls.switched.length, 1, 'the retry issued ONE switch request');
  assert.equal(answer.escalated, false, 'the marker is cleared, so no T7 takeover is delivered');
  assert.equal(answer.reason, 'escalation_target_same_model', 'the boundary is the one that decides');
  assert.equal(w.calls.deliveries.length, 0, 'never a handoff for a lane that did not move model');
});

// ===================================================================================================
// The trigger is recorded on the lane's NEWEST final-review row, and the handoff comes from it
// ===================================================================================================

test('the T7 takeover records escalated_trigger=\'T7\' on the newest final-review row', async () => {
  const w = world();
  w.over.calls = { [LEAD_SESSION]: callsOf(WINDOW + 1) };
  insertRequested(w, { id: 'frv_old', round: 1, head: H2, requestedAt: new Date(T0 - 60 * MINUTE).toISOString() });
  // `lane_final_reviews_open` admits ONE `requested` row per ticket (the one-in-flight gate), so the
  // older row is settled before the newer one is opened — exactly the order production writes them.
  w.laneReviewStore.mutate('settleFinalReviewRow', {
    id: 'frv_old', state: 'done', verdict: 'approve', confidence: 90, findingsCount: 0,
    invalidReason: null, escalatedTrigger: null, settledAt: AT,
  });
  insertRequested(w, { id: 'frv_new', round: 2, head: H1, requestedAt: AT });
  // Both rows are SETTLED: a `requested` row is an OPEN exclusion, which holds the takeover open — so a
  // lane with a review in flight is exactly the lane the takeover must not touch. `markFinalReviewEscalated`'s
  // own doc names the settled row as its target.
  w.laneReviewStore.mutate('settleFinalReviewRow', {
    id: 'frv_new', state: 'done', verdict: 'request_changes', confidence: 40, findingsCount: 0,
    invalidReason: null, escalatedTrigger: null, settledAt: AT,
  });
  const check = createNoProgressCheck(w.deps());

  const answer = await check({ lane: getLane(w.db, TICKET), reports: [] });

  assert.equal(answer.escalated, true);
  assert.equal(answer.delivered, true);
  assert.equal(answer.reviewId, 'frv_new', 'the NEWEST row is the one the handoff is built from');
  assert.equal(readFinalReview(w.db, 'frv_new').escalatedTrigger, 'T7', 'the trigger is recorded on that row');
  assert.equal(readFinalReview(w.db, 'frv_old').escalatedTrigger, null, 'and never on an older one');

  const handoff = w.calls.deliveries[0];
  assert.equal(handoff.kind, 'correction');
  // The row is the authority when one exists: its head, not the worktree HEAD.
  assert.match(handoff.text, /Branch lane\/no-progress at 1{12}/);
  assert.match(handoff.text, /trigger T7/);
  assert.equal(w.calls.git.some(([, verb]) => verb === 'rev-parse'), false,
    'a lane WITH a row needs no worktree HEAD read for the handoff');
});

test('the trigger write is once-only — a replayed handoff never rewrites history', async () => {
  const w = world();
  w.over.calls = { [LEAD_SESSION]: callsOf(WINDOW + 1) };
  insertRequested(w, { id: 'frv_one', round: 1, head: H1 });
  const deps = w.deps();

  const first = await deliverNoProgressTakeover(
    { ticketId: TICKET, escalation: { trigger: 'T7', model_choice: { model: TL_MODEL } } }, deps,
  );
  assert.equal(first.delivered, true);
  assert.equal(readFinalReview(w.db, 'frv_one').escalatedTrigger, 'T7');

  // A second delivery for the same row is refused by the op's own `escalated_trigger IS NULL` predicate,
  // so the FIRST trigger wins (0 rows changed). The handoff still goes out — delivery is not the record.
  w.laneReviewStore.mutate('markFinalReviewEscalated', { id: 'frv_one', trigger: 'T4' });
  assert.equal(readFinalReview(w.db, 'frv_one').escalatedTrigger, 'T7', 'the first trigger is preserved');
});

// ===================================================================================================
// A `mode:'fresh_worker'` answer delivers the TAKEOVER text, not the routine
// ===================================================================================================

test('a fresh_worker escalation delivers the takeover handoff, and the trigger is still recorded', async () => {
  const w = world();
  insertRequested(w, { id: 'frv_fresh', round: 1, head: H1 });
  w.laneReviewStore.mutate('settleFinalReviewRow', {
    id: 'frv_fresh', state: 'done', verdict: 'request_changes', confidence: 40, findingsCount: 1,
    invalidReason: null, escalatedTrigger: null, settledAt: AT,
  });
  const escalation = {
    escalated: true, mode: 'fresh_worker', trigger: 'T7',
    evidence: { active_min: 130, window_min: 120, progress_at: AT },
    model: TL_MODEL, worker_ctm_session_id: 'sess-fresh-1',
    brief_path: '/tmp/ctm-t7-lane/.ctm-checkpoint/takeover-111111111111.md',
    landing_reds: ['job-7'],
  };

  const answer = await deliverNoProgressTakeover({ ticketId: TICKET, escalation }, w.deps());

  assert.equal(answer.delivered, true);
  assert.equal(answer.reviewId, 'frv_fresh');
  const handoff = w.calls.deliveries[0];
  assert.equal(handoff.kind, 'correction');
  assert.equal(handoff.text, renderFreshTakeoverHandoff({
    trigger: 'T7',
    evidence: { active_min: 130, window_min: 120, progress_at: AT },
    model: TL_MODEL,
    workerId: 'sess-fresh-1',
    briefPath: '/tmp/ctm-t7-lane/.ctm-checkpoint/takeover-111111111111.md',
    branch: 'lane/no-progress',
    head: H1,
    landingReds: ['job-7'],
  }));
  // The takeover block, not the routine one: the lead is told its model is unchanged.
  assert.match(handoff.text, /Your own model is unchanged\./);
  assert.doesNotMatch(handoff.text, /switch/i);
  assert.equal(readFinalReview(w.db, 'frv_fresh').escalatedTrigger, 'T7', 'the row still records the trigger');
});

// ===================================================================================================
// The pure fields builder — no db, no clock, no I/O
// ===================================================================================================

test('buildNoProgressHandoff: pure field mapping — blocking OPEN findings only, diff path from the resolved head', () => {
  const lane = {
    slug: 'lane-x', ticketId: 'tkt',
    placement: { workspace: { path: '/tmp/x', branch: 'lane/x' } },
    modelChoice: { model: LEAD_MODEL },
  };
  const row = null;
  const findings = [
    { findingId: 'F-open', severity: 'blocking', status: 'new', roundFirstSeen: 1, file: 'lib/a.js', line: 3, text: 'a' },
    { findingId: 'F-fixed', severity: 'blocking', status: 'fixed', roundFirstSeen: 1, file: 'lib/b.js', line: 4, text: 'b' },
    { findingId: 'F-nit', severity: 'nit', status: 'new', roundFirstSeen: 2, file: 'lib/c.js', line: 5, text: 'c' },
    { findingId: 'F-persist', severity: 'blocking', status: 'persisting', roundFirstSeen: 1, file: 'lib/d.js', line: 6, text: 'd' },
  ];
  const fields = buildNoProgressHandoff({
    lane, row, findings, head: H2, escalation: { trigger: 'T7', model_choice: { model: TL_MODEL }, evidence: { active_min: 121 } },
  });

  assert.equal(fields.fromModel, LEAD_MODEL, 'a rowless lane names its recorded choice');
  assert.equal(fields.toModel, TL_MODEL);
  assert.equal(fields.trigger, 'T7');
  assert.equal(fields.branch, 'lane/x');
  assert.equal(fields.head, H2);
  assert.equal(fields.diffPath, `.ctm-checkpoint/final-${H2.slice(0, 12)}.diff`);
  assert.deepEqual(fields.openFindings.map((f) => f.id), ['F-open', 'F-persist'], 'only blocking + OPEN statuses');
  assert.deepEqual(fields.landingReds, []);

  // A row, when present, is the authority for head/mergeBase/leadModel.
  const withRow = buildNoProgressHandoff({
    lane, row: { head: H1, mergeBase: 'c'.repeat(40), leadModel: 'model-row-lead' }, findings: [], head: H2,
    escalation: { trigger: 'T7', model_choice: { model: TL_MODEL } },
  });
  assert.equal(withRow.head, H1, 'the row\'s head wins over the worktree HEAD');
  assert.equal(withRow.mergeBase, 'c'.repeat(40));
  assert.equal(withRow.fromModel, 'model-row-lead');
});

// ===================================================================================================
// The per-lane in-flight guard (one ledger read per lane at a time)
// ===================================================================================================

test('the in-flight guard answers {skipped:\'in_flight\'} for a second call while the first is parked', async () => {
  const w = world();
  w.over.calls = { [LEAD_SESSION]: callsOf(WINDOW + 1) };
  const deps = w.deps();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const inner = deps.runReadPoolOp;
  deps.runReadPoolOp = async (op, payload) => { await gate; return inner(op, payload); };
  const check = createNoProgressCheck(deps);
  const lane = getLane(w.db, TICKET);

  const first = check({ lane, reports: [] });
  await flush(); // let the first call reach the parked ledger read
  const second = await check({ lane, reports: [] });

  assert.deepEqual(second, { skipped: 'in_flight' }, 'the overlapping call is refused');
  assert.equal(w.calls.boundary.length, 0, 'and it asked the boundary for nothing');

  release();
  const answer = await first;
  assert.equal(answer.escalated, true, 'the first call still completes');
  assert.equal(w.calls.deliveries.length, 1);

  // The guard is released in `finally`: a THIRD call runs normally again.
  const third = await check({ lane: getLane(w.db, TICKET), reports: [] });
  assert.deepEqual(third, { skipped: 'on_tl_model' }, 'the guard did not leak into the next call');
});

// ===================================================================================================
// FAIL CLOSED — every fault is REPORTED, never thrown into the 60 s tick
// ===================================================================================================

test('a throwing read-pool reader is REPORTED once, never thrown, and no boundary call happens', async () => {
  const w = world();
  w.over.calls = { [LEAD_SESSION]: callsOf(WINDOW + 1) };
  w.over.poolFault = 'ledger unreadable';
  const check = createNoProgressCheck(w.deps());
  const lines = [];
  const lane = getLane(w.db, TICKET);

  const [first, second] = await capturing(async () => [
    await check({ lane, reports: [] }),
    await check({ lane, reports: [] }),
  ], lines);

  assert.deepEqual(first, { escalated: false, reason: 'no_trigger' }, 'an unreadable figure is NO T7');
  assert.deepEqual(second, { escalated: false, reason: 'no_trigger' });
  assert.equal(w.calls.boundary.length, 0, 'never a takeover on a figure that was not read');
  assert.equal(w.calls.deliveries.length, 0);
  assert.equal(lines.filter((line) => line.includes('ledger unreadable')).length, 1,
    'the reader reports the fault ONCE per lane per process, not once per tick');
  assert.equal(lines.some((line) => line.includes(LEAD_SESSION)), false, 'the report names the LANE, never a session id');
});

test('a throw inside the check is REPORTED naming the lane and never escapes the caller', async () => {
  const w = world();
  w.over.calls = { [LEAD_SESSION]: callsOf(WINDOW + 1) };
  const deps = Object.assign(w.deps(), {
    // A landing reader that explodes: this fault is raised by the check's OWN body (collectLaneJobs),
    // not by the reader module — so it exercises createNoProgressCheck's own catch.
    readLandingJob: () => { throw new Error('landing reader exploded'); },
  });
  const reports = [{ state: 'progress', summary: 'working', at: AT, landingJobId: 'job-boom' }];
  const check = createNoProgressCheck(deps);
  const lines = [];

  const answer = await capturing(() => check({ lane: getLane(w.db, TICKET), reports }), lines);

  assert.deepEqual(answer, { escalated: false, reason: 'error' }, 'the fault is answered, never thrown');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /no-progress check failed for lane lane-t7/);
  assert.match(lines[0], /landing reader exploded/);
  assert.equal(lines[0].includes(LEAD_SESSION), false, 'the line names the lane slug, never a session id');
  assert.equal(w.calls.deliveries.length, 0);
});

// ===================================================================================================
// The WATCHDOG TICK: one call per NON-ENDED lane per tick, and a rejection never aborts it
// (lib/program/watchdog.js — the one registration line's call site)
// ===================================================================================================

/** A watchdog over a throwaway handle, with the ONE hook under test injected and every other step left
 *  unwired (exactly the tick's production shape for a caller that wires no optional step). */
function makeWatchdog({ db, store, onNoProgressCheck }) {
  const alerts = [];
  const watchdog = createWatchdog({
    db,
    store: (op, args) => store.mutate(op, args),
    router: { onWatchdogAlert: ({ programId, alert }) => { alerts.push({ programId, alert }); return [alerts.length]; } },
    now: () => new Date(AT),
    lastActivityAt: () => null,
    readLandingJob: null,
    mainDivergence: null,
    hostLoad: null,
    closeDue: null,
    runBatchLoop: null,
    onNoProgressCheck: onNoProgressCheck || null,
  });
  return { watchdog, alerts };
}

/** A program with TWO lanes; `ticketA` is returned open, `ticketB` is ended. */
function tickWorld() {
  const db = memoryDb();
  const store = createProgramStore({ getCoreDb: () => db });
  const programId = store.mutate('programCreate', {
    slug: 'prog-tick', title: 'Program Tick', emCtmSessionId: 'sess-tick-em',
    charterJson: '{"goal_md":"go"}', createdAt: AT,
  }).id;
  const lane = (slug, sessionId) => store.mutate('programLaneCreate', {
    programId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', ctmSessionId: sessionId, harness: 'claude-code', createdAt: AT,
    modelChoiceJson: JSON.stringify(LEAD_CHOICE),
    placementJson: { workspace: { kind: 'git', path: `/tmp/${slug}`, branch: `lane/${slug}` } },
  }).ticket_id;
  const open = lane('lane-tick-a', 'sess-tick-a');
  const ended = lane('lane-tick-b', 'sess-tick-b');
  store.mutate('programLaneUpdate', {
    ticketId: ended, endedJson: JSON.stringify({ at: AT, reason: 'done' }), updatedAt: AT,
  });
  for (const [ticketId, sessionId] of [[open, 'sess-tick-a'], [ended, 'sess-tick-b']]) {
    store.mutate('programReportAppend', {
      ticketId, ctmSessionId: sessionId, state: 'progress', summary: 'working', at: AT,
    });
  }
  return { db, store, programId, open, ended };
}

test('the tick calls onNoProgressCheck ONCE per non-ended lane, never for an ended one', async () => {
  const w = tickWorld();
  const invocations = [];
  const { watchdog } = makeWatchdog({
    db: w.db, store: w.store,
    onNoProgressCheck: (args) => { invocations.push(args.lane.ticketId); return Promise.resolve({ escalated: false }); },
  });

  await watchdog.tickOnce();

  assert.deepEqual(invocations, [w.open], 'exactly the one non-ended lane, exactly once');
  assert.equal(invocations.includes(w.ended), false, 'an ended lane is not handed to the T7 step');
});

test('a REJECTED onNoProgressCheck is logged and never aborts the tick', async () => {
  const w = tickWorld();
  const invocations = [];
  const lines = [];
  const { watchdog } = makeWatchdog({
    db: w.db, store: w.store,
    onNoProgressCheck: (args) => {
      invocations.push(args.lane.ticketId);
      return Promise.reject(new Error('ledger read timed out'));
    },
  });

  const summary = await capturing(async () => {
    const result = await watchdog.tickOnce();
    await flush(); // the tick does not await the hook; its rejection handler runs on a later microtask
    return result;
  }, lines);

  assert.equal(summary.lanes, 1, 'the tick completed its lane loop');
  assert.deepEqual(invocations, [w.open], 'the lane before, during and after the rejection is unaffected');
  assert.equal(lines.filter((line) => /no-progress check failed: ledger read timed out/.test(line)).length, 1,
    'the rejection is REPORTED once, by the tick');
});

test('an UNWIRED onNoProgressCheck leaves exactly today\'s tick (the branch is simply skipped)', async () => {
  const w = tickWorld();
  const { watchdog } = makeWatchdog({ db: w.db, store: w.store, onNoProgressCheck: null });

  const summary = await watchdog.tickOnce();

  assert.equal(summary.lanes, 1, 'the tick still walks the one open lane');
});

// ===================================================================================================
// PRODUCTION WIRING (a regression guard, the same shape the stall hook's own carries): the ONE
// registration line in lib/program/watchdog-wiring.js is what makes the tick-side step real. Without it
// lib/program/watchdog.js's `if (onNoProgressCheck)` branch is dead — the module would ship, be tested,
// and never run.
// ===================================================================================================

test('PROD WIRING: startProgramWatchdog hands the tick an onNoProgressCheck built by the new module', () => {
  const { readLogicalSource, extractFunctionSource } = require('./helpers/source-slice');
  const wiringPath = path.join(__dirname, '..', 'lib', 'program', 'watchdog-wiring.js');
  const source = readLogicalSource(wiringPath);
  const fn = extractFunctionSource(source, 'startProgramWatchdog', { sourcePath: wiringPath }).text;

  // `^\s*` (not a bare substring) so a COMMENTED-OUT registration cannot satisfy the guard — the key
  // must be a real property of the literal, the shape `objectLiteralAfter` keys require too.
  assert.match(
    fn,
    /^\s*onNoProgressCheck:\s*require\([^)]*no-progress-takeover[^)]*\)\.createNoProgressCheck\(/m,
    'startProgramWatchdog must hand lib/program/watchdog.js an onNoProgressCheck built by ./no-progress-takeover',
  );
  assert.match(
    fn,
    /^\s*onNoProgressCheck:[\s\S]{0,200}productionNoProgressDeps\(/m,
    'and its deps must come from productionNoProgressDeps, not a bare value',
  );
});
