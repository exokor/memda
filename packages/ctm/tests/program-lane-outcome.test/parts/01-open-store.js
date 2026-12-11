// @test-inputs: ../../../lib/program/lane-outcome.js ../../../lib/migrations/v78-program-lane-outcomes.js ../../../lib/program/program-ops.js ../../../lib/program/lane-close.js ../../../lib/program/store-read.js ../../../lib/storage/program-store.js ../../../lib/storage/program-criteria-store.js ../../../lib/landing/queue.js ../../../lib/landing/git.js ../../../lib/transcript-source.js ../../../bin/lane-outcomes-backfill.js ../../../bin/lead-scorecard.js ../../../lib/program/report.js ../../../lib/program/program-close.js ../../../lib/program/watchdog.js ../../../lib/program/watchdog-lane-steps.js ../../../lib/program/lane-create.js ../../../lib/migrations/v89-lane-outcome-policy-columns.js ../../../lib/migrations/v86-lane-final-reviews.js ../../../lib/storage/lane-review-store.js ../../../lib/program/lane-marker.js ../../../lib/lane-review/constants.js
'use strict';
const S = require('../state');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const AT = '2026-11-20T00:00:00.000Z';
const POLICY_AT = '2026-11-29T00:00:00.000Z';
const ECONOMY_MODEL = 'deepseek-v4';
const STRONG_MODEL = 'claude-opus-4-5';



/* ------------------------------------------------------------------ *
 * Each end path writes exactly one row
 * ------------------------------------------------------------------ */

function openStore() {
  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  const store = S.createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  // The lane's worker rows live outside the program store's own DDL (v35): created only when the test
  // wants a worker failure record to read ("plus worker failure_json").
  db.exec('CREATE TABLE IF NOT EXISTS worker_sessions (ctm_session_id TEXT, parent_ctm_session_id TEXT, failure_json TEXT)');
  return { db, store };
}

/** A program, its EM, and the close primitives `laneEnd` needs (all fakes; no port, no process). */
async function world() {
  const { db, store } = openStore();
  const states = new Map();
  const deps = {
    db,
    mutate: store.mutate,
    staffingDeps: { getSetting: (key, def) => (key === 'staffing_defaults' ? S.TL_STAFFING : def), listModelOptions: async () => [] },
    now: () => new Date(AT),
    laneLiveness: (id) => ({ state: states.get(id) || 'live', parked_at: null, park_reason: null }),
    closeLaneRuntime: async (id) => { states.set(id, 'absent'); return { state: 'closed' }; },
    resumeLaneRuntime: async (input) => { states.set(input.ctmSessionId, 'live'); return { ok: true, id: input.ctmSessionId }; },
    wakeSession: async (id) => { states.set(id, 'live'); return true; },
  };
  const started = await S.startProgram({ callerSessionId: 'sess-em', slug: 'prog-outcome' }, deps);
  return { db, store, deps, programId: started.program_id };
}

function addLane(w, { slug, ctmSessionId = 'sess-tl-1', laneClass = 'mechanical', modelChoice = { model: 'model-alpha', route: null, source: 'rule' }, repoRoot = '' } = {}) {
  return w.store.mutate('programLaneCreate', {
    programId: w.programId, slug, title: `prog-outcome/${slug}`, laneClass, whySession: 'multi_wp',
    scopeMd: 's', sourceMd: 'src', repoRoot, ctmSessionId, createdAt: AT, harness: 'claude-code',
    modelChoiceJson: JSON.stringify(modelChoice),
  });
}

function outcomeRows(db) {
  // A store whose ledger table was never created (no end has recorded an outcome) has no rows — not an
  // error, and never a reason to create one from a reader.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'program_lane_outcomes'").get()) return [];
  return db.prepare('SELECT * FROM program_lane_outcomes ORDER BY ticket_id').all();
}

/* ------------------------------------------------------------------ *
 * SETTLEMENT: a lane whose landing job outlives it is recomputed, never frozen
 * ------------------------------------------------------------------ */

// The real reason the `settled` column exists: a lane's turn ends long before its gate does. These tests
// use a real landing ROOT on disk (`<root>/jobs/<id>.json`, `contract: 1` — the queue's own fence), so
// the pending fact comes from lib/landing/queue.js#listJobs rather than from a hand-built object.
function writeLandingJob(jobsDir, id, session, state) {
  fs.writeFileSync(path.join(jobsDir, `${id}.json`), JSON.stringify({
    contract: 1, id, state, submittedBy: { session }, timestamps: { queued: AT },
  }), 'utf8');
}

/** A store + one ended lane whose session submitted exactly one landing job, in `state`. */
function settlementWorld(root, state, outcome = 'completed') {
  const jobsDir = path.join(root, 'landing', 'jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const db = new Database(path.join(root, 'core.db'));
  // Scratch store: no fsync per ensureOnce DDL (it ran this file past its 60 s tier under load).
  db.pragma('synchronous = OFF');
  S.OPEN_DBS.push(db);
  const store = S.createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  store.mutate('programCreate', { id: 'prg_settle', slug: 'sa-settle', title: 'sa-settle', emCtmSessionId: 'sess-em', charter: {}, createdAt: AT });
  const ticket = 'lane_settle_000000000001';
  store.mutate('programLaneCreate', {
    ticketId: ticket, programId: 'prg_settle', slug: 'lane-settle', title: 'lane-settle', laneClass: 'mechanical',
    whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: path.join(root, 'repo'),
    ctmSessionId: 'sess-tl-settle', createdAt: AT, harness: 'claude-code',
    modelChoiceJson: JSON.stringify({ model: 'model-alpha', route: null, source: 'rule' }),
  });
  store.mutate('programLaneUpdate', {
    ticketId: ticket, updatedAt: AT,
    endedJson: JSON.stringify({ at: AT, by: 'em', outcome, reason: 'turn over, gate still running' }),
  });
  writeLandingJob(jobsDir, 'job_settle_1', 'sess-tl-settle', state);
  return { db, ticket, deps: { db, now: AT, landingRootDir: path.join(root, 'landing') } };
}

function sessionOf(n) {
  return `sess-fx-${n}`;
}

/** The shaped fixture: program rows, one landed job file per landed lane, a report per unmet
 *  criterion, and one transcript per lane that carries a structured error. */
function buildFixture(root) {
  const jobsDir = path.join(root, 'landing', 'jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const db = new Database(path.join(root, 'core.db'));
  db.pragma('synchronous = OFF'); // scratch store, see settlementWorld
  const store = S.createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  db.exec('CREATE TABLE IF NOT EXISTS agent_sessions (ctm_session_id TEXT, jsonl_path TEXT)');
  store.mutate('programCreate', { id: 'prg_fixture', slug: 'sa-fixture', title: 'sa-fixture', emCtmSessionId: 'sess-em', charter: {}, createdAt: AT });
  const insertReport = db.prepare('INSERT INTO program_reports (ticket_id, ctm_session_id, state, summary, criteria_json, at) VALUES (?, ?, ?, ?, ?, ?)');
  const insertSession = db.prepare('INSERT INTO agent_sessions (ctm_session_id, jsonl_path) VALUES (?, ?)');

  for (const lane of S.FIXTURE) {
    const ticket = `lane_0000000000000${String(lane.n).padStart(3, '0')}`;
    const ended = lane.outcome
      ? { at: AT, by: 'em', outcome: lane.outcome, reason: `${lane.outcome} on the fixture`, ...(lane.dropCause ? { drop_cause: lane.dropCause } : {}) }
      : null;
    store.mutate('programLaneCreate', {
      ticketId: ticket,
      programId: 'prg_fixture', slug: `lane-${lane.n}`, title: `lane-${lane.n}`, laneClass: lane.laneClass,
      whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: path.join(root, 'repo'),
      ctmSessionId: sessionOf(lane.n), createdAt: AT, harness: 'claude-code',
      modelChoiceJson: JSON.stringify({ model: lane.model, route: null, source: 'rule' }),
    });
    if (ended) store.mutate('programLaneUpdate', { ticketId: ticket, endedJson: JSON.stringify(ended), updatedAt: AT });
    if (lane.landed) {
      // `contract: 1` is lib/landing/state.js's own fence — a job file without it is not a job
      // (`lib/landing/queue.js#readJob` refuses it), so the fixture writes what the queue writes.
      fs.writeFileSync(path.join(jobsDir, `job_${lane.n}.json`), JSON.stringify({
        contract: 1, id: `job_${lane.n}`, state: 'landed', submittedBy: { session: sessionOf(lane.n) },
        timestamps: { landed: AT },
      }), 'utf8');
    }
    if (lane.criteriaUnmet) insertReport.run(ticket, sessionOf(lane.n), 'ready', 'ready', JSON.stringify([{ id: 'c1', met: false }]), AT);
    if (lane.error || lane.usage) {
      const jsonl = path.join(root, `transcript-${lane.n}.jsonl`);
      const records = [];
      if (lane.error) records.push({ type: 'system', subtype: 'api_error', error: lane.error });
      if (lane.usage) records.push({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: lane.usage } } });
      fs.writeFileSync(jsonl, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`, 'utf8');
      insertSession.run(sessionOf(lane.n), jsonl);
    }
  }
  db.close();
  return { dbPath: path.join(root, 'core.db'), jobsDir };
}

/** Drive the backfill's CLI IN PROCESS (`backfill.main(argv, io)`), capturing what it prints through
 *  the `io` seam, so this unit-tier file needs no child process and never touches `process.stdout`
 *  (patching that would swallow the test runner's own report lines). */
async function runCli(argv) {
  const out = [];
  const err = [];
  const code = await S.backfill.main(argv, {
    stdout: (text) => { out.push(String(text)); },
    stderr: (text) => { err.push(String(text)); },
  });
  return { code, stdout: out.join(''), stderr: err.join('') };
}

/* ------------------------------------------------------------------ *
 * The v89 migration
 * ------------------------------------------------------------------ */

function columnsOf(db, table) {
  return db.pragma(`table_info('${table}')`).map((row) => String(row.name));
}

function openPolicyStore() {
  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  const store = S.createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  // v86's tables come up at boot in production (the boot ensures catalog); a lane end therefore always
  // reads a real `lane_final_reviews` — an EMPTY one, not a missing one.
  S.createLaneReviewStore({ getCoreDb: () => db }).ensureOnce();
  db.exec('CREATE TABLE IF NOT EXISTS worker_sessions (ctm_session_id TEXT, parent_ctm_session_id TEXT, failure_json TEXT)');
  return { db, store };
}

/** A program + one ENDED lane; `modelChoice` and `placementJson` are injected as the caller needs. */
function policyWorld({ ticket = 'lane_policy_000000000001', modelChoice = { model: ECONOMY_MODEL, route: null, source: 'rule' }, placementJson } = {}) {
  const { db, store } = openPolicyStore();
  store.mutate('programCreate', { id: 'prg_policy', slug: 'sa-policy', title: 'sa-policy', emCtmSessionId: 'sess-em', charter: {}, createdAt: POLICY_AT });
  store.mutate('programLaneCreate', {
    ticketId: ticket, programId: 'prg_policy', slug: 'lane-policy', title: 'lane-policy', laneClass: 'mechanical',
    whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: '', ctmSessionId: 'sess-tl-1',
    createdAt: POLICY_AT, harness: 'claude-code', modelChoiceJson: JSON.stringify(modelChoice), placementJson,
  });
  store.mutate('programLaneUpdate', {
    ticketId: ticket, updatedAt: POLICY_AT,
    endedJson: JSON.stringify({ at: POLICY_AT, by: 'em', outcome: 'completed', reason: 'turn over' }),
  });
  return { db, store, ticket };
}

/** A real worktree dir carrying a real lane marker, so the default reader (on the worktree) is used. */
function markedWorktree(marker) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-outcome-policy-'));
  const gitDir = path.join(root, '.git');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, S.MARKER_FILENAME), `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
  // programLaneUpdate/`programLaneCreate` both take the JSON COLUMN as a string (a raw object would be
  // `String({...})` = '[object Object]').
  return { root, placementJson: JSON.stringify({ workspace: { kind: 'git', path: root } }) };
}

/** The policy marker an economy lane carries: cell + pair + review level + a policy basis. */
function economyMarker(overrides = {}) {
  return {
    version: 1, programId: 'prg_policy', ticketId: 'lane_policy_000000000001', branch: 'lane/x',
    reviewPolicy: 'final', workType: 'bugfix', reviewLevel: 'L1', raisedFrom: 'L0',
    pairKey: S.PAIR_KEY, strongModel: STRONG_MODEL, economyModel: ECONOMY_MODEL,
    cell: 'bugfix/recipe/ordinary', nature: 'recipe', risk: 'ordinary',
    judgementKinds: ['external_contract'], policyBasis: 'calibrated',
    ...overrides,
  };
}

/** Insert two final-review VERDICT rows for `ticketId` through the production owner writer. */
function addFinalReviews(db, ticketId) {
  const store = S.createLaneReviewStore({ getCoreDb: () => db });
  store.mutate('insertFinalReview', {
    id: `${ticketId}_r1`, ticketId, round: 1, head: 'head1', mergeBase: 'base1', patchId: 'p1',
    leadModel: ECONOMY_MODEL, reviewerMode: 'fresh', reviewerReason: 'flag_default',
    reviewerModel: STRONG_MODEL, reviewerRoute: 'opencode', state: 'done', verdict: 'request_changes',
    requestedAt: '2026-11-29T01:00:00.000Z', settledAt: '2026-11-29T01:05:00.000Z',
  });
  store.mutate('insertFinalReview', {
    id: `${ticketId}_r2`, ticketId, round: 2, head: 'head2', mergeBase: 'base1', patchId: 'p2',
    leadModel: ECONOMY_MODEL, reviewerMode: 'warm', reviewerReason: 'same_reviewer',
    reviewerModel: STRONG_MODEL, reviewerRoute: 'opencode', state: 'done', verdict: 'approve',
    requestedAt: '2026-11-29T02:00:00.000Z', settledAt: '2026-11-29T02:03:00.000Z',
  });
}

/* The record-only `nature_signals`
   in counts_json — read from the lane's diff, OMITTED (never invented) when nobody read it. A fake
   `runGit` rides the dep bundle, so this unit file spawns no git child (tools/tier-placement-lint.js). */
function sourceHunk(pathName, addedLines) {
  return [`diff --git a/${pathName} b/${pathName}`, `--- a/${pathName}`, `+++ b/${pathName}`, `@@ -0,0 +1,${addedLines.length} @@`, ...addedLines.map((line) => `+${line}`)].join('\n');
}
function makeLane(store, started, slug, placementJson) {
  const lane = store.mutate('programLaneCreate', { programId: started.program_id, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: '', ctmSessionId: `sess-${slug}`, createdAt: POLICY_AT, modelChoiceJson: JSON.stringify({ model: ECONOMY_MODEL, route: null, source: 'rule' }) });
  if (placementJson) store.mutate('programLaneUpdate', { ticketId: lane.ticket_id, placementJson, updatedAt: POLICY_AT });
  return lane;
}
exports.openStore = openStore;
exports.world = world;
exports.addLane = addLane;
exports.outcomeRows = outcomeRows;
exports.writeLandingJob = writeLandingJob;
exports.settlementWorld = settlementWorld;
exports.sessionOf = sessionOf;
exports.buildFixture = buildFixture;
exports.runCli = runCli;
exports.columnsOf = columnsOf;
exports.openPolicyStore = openPolicyStore;
exports.policyWorld = policyWorld;
exports.markedWorktree = markedWorktree;
exports.economyMarker = economyMarker;
exports.addFinalReviews = addFinalReviews;
exports.sourceHunk = sourceHunk;
exports.makeLane = makeLane;
