// @test-inputs: ../../../lib/lane-trial/checkpoint.js ../../../lib/lane-trial/checkpoint-brief.js ../../../lib/lane-trial/store.js ../../../lib/lane-trial/guardrail.js ../../../lib/lane-trial/enroll.js ../../../lib/lane-trial/report.js ../../../lib/storage/lane-trial-store.js ../../../lib/migrations/v85-lane-trials.js ../../../lib/api/programs/ ../../../lib/program/lane-create.js ../../../lib/program/board.js ../../../lib/program/watchdog.js ../../../bin/lane-trial-report.js ../../../../../tools/checkpoint-receipt-check.js ../../../../agent/lib/program-tools.js ../../../../agent/memory/ctm-context-client/parts/02-program-lane.js
'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const AT = '2026-11-25T00:00:00.000Z';
const SESSION_B = 'sess-lane-b';
const REVIEWER_MODEL = 'claude-opus-4-5';
const REVIEWER_ROUTE = 'opencode';
const ARM_B_MODEL = 'deepseek-v4p1-flash';
const MARKER_FILENAME = 'ctm-program-lane.json';
const T0 = '2026-11-20T00:00:00.000Z';
const T1 = '2026-11-21T00:00:00.000Z';
const T_BEFORE = '2026-11-19T00:00:00.000Z';



function memoryDb() {
  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  return db;
}

// ── git fixtures ────────────────────────────────────────────────────────────────────────────────
//
// Every git spawn lives in tests/helpers/git-repo-fixture.js — a spawn call in a `tests/**.test.js`
// file classifies as integration/e2e and fails tools/tier-placement-lint.js on a unit-tier file (and the
// git-spawn rule would demand sanitizedGitEnv() in the call expression). `gitIn(dir)` is that helper's
// git, run inside `dir`; `makeGitRepo({...})` hands back `{dir, sha, git}`.

/** The door's injected git runner: argv only, no shell, `{ok, stdout, stderr, status}` — never throws.
 *  ASYNC, matching the production `defaultGit` seam (the door awaits every call so it never blocks CTM's
 *  serving thread on a `write-tree`/`diff`). */
function injectedGit(dir) {
  const git = S.gitIn(dir);
  return async (cwd, args) => {
    try {
      return { ok: true, stdout: git(...args), stderr: '', status: 0 };
    } catch (error) {
      /* expected: git legitimately exits non-zero here (an unstaged diff, an empty cache) — the door reads .ok */
      const stdout = error && error.stdout !== undefined ? String(error.stdout) : '';
      const stderr = error && error.stderr !== undefined ? String(error.stderr) : '';
      return { ok: false, stdout, stderr, status: error && typeof error.status === 'number' ? error.status : null };
    }
  };
}

/** A throwaway git repo with one seed commit (README.md + a.txt tracked), cleaned up by `t`. */
function mkRepo(t) {
  const repo = S.makeGitRepo({ prefix: 'ctm-lane-trial-checkpoint-' });
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(repo.dir, 'README.md'), '# base\n');
  fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'a\n');
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', 'seed');
  return { root: repo.dir };
}

/** Stage a change to a tracked file (content staged, working tree equal to the index). */
function stageFile(dir, name, content) {
  fs.writeFileSync(path.join(dir, name), content);
  S.gitIn(dir)('add', name);
}

// ── the world: program + ruling + arm-B lane + trial + enrollment ────────────────────────────────

function ownerStore(db) {
  return S.createLaneTrialStore({ getCoreDb: () => db });
}
function laneTrialMutateFor(db) {
  return (op, args) => ownerStore(db).mutate(op, args);
}

/**
 * The whole door world over a temp handle. `workspacePath` is the lane's recorded worktree (its
 * workspace.path); `cgwd` is what the test's injected git runs against.
 */
function world({ arm = 'B', workspacePath = null, ticketId = undefined, trialOverrides = {}, revokedRuling = false, scopeMd = 'Land the checkpoint door.' } = {}) {
  const db = memoryDb();
  const programStore = S.createProgramStore({ getCoreDb: () => db });
  const laneTrialStore = S.createLaneTrialStore({ getCoreDb: () => db });
  const programId = programStore.mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: 'sess-em',
    charterJson: JSON.stringify({ goal_md: 'go' }), createdAt: AT,
  }).id;
  const ruling = programStore.mutate('programRulingAdd', {
    scope: programId, textVerbatim: `Run the two-arm trial; ${REVIEWER_MODEL} reviews through ${REVIEWER_ROUTE}.`, saidAt: AT,
  });
  if (revokedRuling) programStore.mutate('programRulingRevoke', { id: ruling.id, reason: 'owner reverted', revokedAt: AT });
  const lane = programStore.mutate('programLaneCreate', {
    programId, slug: 'lane-b', title: 'Lane B', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd, ctmSessionId: SESSION_B, createdAt: AT,
    ...(ticketId ? { ticketId } : {}),
    placementJson: workspacePath ? { workspace: { path: workspacePath } } : null,
  });
  const trial = laneTrialStore.mutate('trialInsert', {
    id: 'trl_1', programId, title: 'Trial: opus reviews', armBModel: ARM_B_MODEL,
    reviewerModel: REVIEWER_MODEL, reviewerRoute: REVIEWER_ROUTE, basisRulingId: ruling.id,
    allocation: 'alternate', targetPerArm: 20, state: 'active', pauseJson: null, createdAt: AT, updatedAt: AT,
    ...trialOverrides,
  });
  laneTrialStore.mutate('enrollmentInsert', {
    ticketId: lane.ticket_id, trialId: trial.id, arm, seq: 1, leadModel: ARM_B_MODEL, enrolledAt: AT, allocJson: null,
  });
  const dbModule = {
    db, dbFor: () => db, getDomainDb: () => db,
    laneTrialStoreMutate: (op, args) => laneTrialStore.mutate(op, args),
    getSetting: () => undefined, setSetting: () => {}, flushWal: () => {},
  };
  return { db, programStore, laneTrialStore, programId, ticketId: lane.ticket_id, rulingId: ruling.id, dbModule };
}

/** The door deps: the world's handle, the owner write, an injected git over `dir`, a fixed clock. */
function doorDeps(w, dir, overrides = {}) {
  return {
    db: w.db,
    laneTrialMutate: laneTrialMutateFor(w.db),
    git: injectedGit(dir),
    now: () => AT,
    flag: () => true,
    newReviewId: () => `ckr_${String((S.REVIEW_SEQ += 1)).padStart(14, '0')}`,
    createWorkerSession: async () => ({ ctm_session_id: 'sess-reviewer-1' }),
    ...overrides,
  };
}

/** The refusal code a rejected door call carries (asserts it IS a ProgramError with that code). */
async function refusalCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code, `expected refusal ${code}, got ${error && error.code} (${error && error.message})`);
    return true;
  });
  return true;
}
function verdictBlock(obj) {
  return `Some report prose.\n\n\`\`\`checkpoint-verdict\n${JSON.stringify(obj)}\n\`\`\`\n`;
}

// ===================================================================================================
// Settle + the receipt, and the REAL checker
// ===================================================================================================

/** A requested row, as requestCheckpoint would have left it. */
function insertRequested(w, { id, tree, head, kind = 'diff', round = 1, requestedAt = AT, workerCtmSessionId = 'sess-reviewer-1' }) {
  w.laneTrialStore.mutate('checkpointInsert', {
    id, ticketId: w.ticketId, trialId: 'trl_1', kind, tree, head, round,
    workerCtmSessionId, reviewerModel: REVIEWER_MODEL, reviewerRoute: REVIEWER_ROUTE,
    state: 'requested', verdict: null, confidence: null, findingsCount: null, diffStatsJson: null,
    invalidReason: null, requestedAt, settledAt: null,
  });
}

function writeMarker(gitDir, overrides = {}) {
  fs.writeFileSync(path.join(gitDir, MARKER_FILENAME), `${JSON.stringify({
    version: 1, programId: 'prog_1', ticketId: 'lane-checkpoint-1', branch: 'main', atMs: 1, trialArm: 'B', ...overrides,
  })}\n`);
}

/**
 * Run the REAL checker in-process over `root`: tools/checkpoint-receipt-check.js#main() reads
 * process.cwd() for its git calls, so we chdir into the repo, capture its stdout/stderr, and restore
 * both (plus cwd) in `finally`. In-process rather than a `node <script>` subprocess because a spawn
 * call in this unit-tier file is a tier-placement violation (see the fixtures note above).
 *
 * @returns {{status:number, stdout:string, stderr:string}}
 */
function runCheck(root) {
  const prevCwd = process.cwd();
  const out = [];
  const err = [];
  const stdoutWrite = process.stdout.write;
  const stderrWrite = process.stderr.write;
  process.stdout.write = (chunk) => { out.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { err.push(String(chunk)); return true; };
  try {
    process.chdir(root);
    return { status: S.check.main(), stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.chdir(prevCwd);
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
  }
}

// ===================================================================================================
// The HTTP route, and the Memda tool
// ===================================================================================================

function responseRecorder() {
  return {
    status: 0, headers: null, body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

function jsonReq(payload, { bearer = null, sessionId = null } = {}) {
  const { Readable } = require('node:stream');
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  if (bearer) req.headers.authorization = `Bearer ${bearer}`;
  if (sessionId) req.headers['x-ctm-session-id'] = sessionId;
  return req;
}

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

// ===================================================================================================
// Guardrail
// ===================================================================================================

/** One landing-queue job record, in the shape lib/landing/queue.js#listJobs returns. */
function job(overrides = {}) {
  return {
    id: 'job_1',
    state: 'landed',
    kind: null,
    branch: null,
    submittedBy: { session: null, pid: 1, cwd: '/repo' },
    timestamps: { queued: AT },
    progress: {},
    ...overrides,
  };
}

/** The guardrail's injected reads over a fixed job list and git-log stdout — no repo, no spawn. */
function guardrailDepsFor(db, jobs, logText = '') {
  return {
    db,
    landingRoot: '/landing',
    repoRoot: '/repo',
    listJobs: () => jobs,
    git: async () => ({ ok: true, stdout: logText, stderr: '', status: 0 }),
  };
}

/** One landed landing-queue job carrying a changed-paths list. */
function landJob(id, session, tsIso, paths) {
  return { id, state: 'landed', kind: null, branch: null, submittedBy: { session }, timestamps: { landed: tsIso }, changedPaths: paths, progress: {} };
}

/** One failed landing job for a lane. */
function failJob(id, session, tsIso) {
  return { id, state: 'failed', kind: null, branch: null, submittedBy: { session }, timestamps: { failed: tsIso }, progress: {} };
}

function endedLane(ticketId, sessionId, modelChoice = null) {
  return { ticketId, programId: 'prog_wp5', slug: `lane-${ticketId}`, ctmSessionId: sessionId, laneClass: 'implementation', modelChoice, ended: { at: AT, outcome: 'completed' } };
}

/**
 * The fixture: 12 ended lanes per arm with made-up ids. A lands 10 (8 clean), B lands 12
 * (10 clean); one reverted job per arm, one 7-day refix per arm, one failed-before-landing lane and
 * one `reworked` label in A, and B carries the git-level receipt_violations / plan_compliance facts.
 */
function trialFixture({ endedPerArm = 12 } = {}) {
  const trial = { id: 'trl_wp5', programId: 'prog_wp5', title: 'trial', allocation: 'alternate', targetPerArm: 20, state: 'active', createdAt: AT };
  const enrollments = [];
  const lanes = [];
  const jobs = [];
  const reviews = [];
  const usage = [];
  const workers = [];
  const questions = [];
  const jobCommits = {};
  const laneDiff = {};
  const revertedJobIds = [];

  const addEnrollment = (ticketId, arm, seq) => enrollments.push({ ticketId, trialId: trial.id, arm, seq, leadModel: 'm-lead', enrolledAt: AT, allocJson: null });

  // ── arm A ─────────────────────────────────────────────────────────────────────────────────────
  for (let k = 1; k <= endedPerArm; k += 1) {
    const ticket = `TA${k}`;
    const session = `sessA${k}`;
    const choice = k === 7 ? { source: 'escalation', reason: 'stalled' }
      : (k === 8 ? { source: 'rule', history: [{ model: 'm1' }, { model: 'm2' }] } : { source: 'rule', model: 'm-lead' });
    lanes.push(endedLane(ticket, session, choice));
    addEnrollment(ticket, 'A', k);
    usage.push({ sessionId: session, model: 'm-lead', costMicros: 1000000 });
  }
  jobs.push(landJob('ja1', 'sessA1', T0, ['src/a1'])); revertedJobIds.push('ja1'); // A1: reverted
  jobs.push(landJob('ja2', 'sessA2', T0, ['lib/a2'])); // A2: refixed below
  jobs.push(landJob('jrefix_a', 'sess-unowned-a', T1, ['lib/a2'])); // the 7-day refix of A2
  for (let k = 3; k <= 10; k += 1) jobs.push(landJob(`ja${k}`, `sessA${k}`, T0, [`src/a${k}`]));
  jobs.push(failJob('jf5', 'sessA5', T_BEFORE)); // A5: a failed landing before its landing
  workers.push({ ctmSessionId: 'sessA2-w', parentCtmSessionId: 'sessA2', launchJson: '{}', label: '' });
  workers.push({ ctmSessionId: 'sessA1-r', parentCtmSessionId: 'sessA1', launchJson: JSON.stringify({ checkpointReviewId: 'ckr_a' }), label: '' });
  workers.push({ ctmSessionId: 'sessA6-w', parentCtmSessionId: 'sessA6', launchJson: '{}', label: 'reworked' });
  usage.push({ sessionId: 'sessA2-w', model: 'm-w', costMicros: 500000 });
  usage.push({ sessionId: 'sessA1-r', model: 'm-r', costMicros: 250000 });
  reviews.push({ ticketId: 'TA3', kind: 'diff', tree: 'tA3a', state: 'done', verdict: 'request_changes', confidence: 60, requestedAt: '2026-11-20T00:00:00Z' });
  reviews.push({ ticketId: 'TA3', kind: 'diff', tree: 'tA3b', state: 'done', verdict: 'approve', confidence: 90, requestedAt: '2026-11-20T01:00:00Z' });
  reviews.push({ ticketId: 'TA4', kind: 'diff', tree: 'tA4a', state: 'done', verdict: 'approve', confidence: 90, requestedAt: '2026-11-20T02:00:00Z' });
  reviews.push({ ticketId: 'TA5', kind: 'plan', tree: null, state: 'done', verdict: 'approve', confidence: 80, requestedAt: '2026-11-20T03:00:00Z' });
  questions.push({ kind: 'program', ticketId: 'TA3', decidedBy: 'owner' });
  questions.push({ kind: 'owner', sessionId: 'sessA4' });

  // ── arm B ─────────────────────────────────────────────────────────────────────────────────────
  for (let k = 1; k <= endedPerArm; k += 1) {
    const ticket = `TB${k}`;
    const session = `sessB${k}`;
    lanes.push(endedLane(ticket, session, { source: 'rule', model: 'm-cheap' }));
    addEnrollment(ticket, 'B', endedPerArm + k);
    usage.push({ sessionId: session, model: 'm-cheap', costMicros: 400000 });
  }
  for (let k = 1; k <= 12; k += 1) jobs.push(landJob(`jb${k}`, `sessB${k}`, T0, [`src/b${k}`]));
  jobs.push(landJob('jrefix_b', 'sess-unowned-b', T1, ['src/b2'])); // the 7-day refix of B2
  revertedJobIds.push('jb1'); // B1: reverted
  workers.push({ ctmSessionId: 'sessB3-w', parentCtmSessionId: 'sessB3', launchJson: '{}', label: '' });
  workers.push({ ctmSessionId: 'sessB1-r', parentCtmSessionId: 'sessB1', launchJson: JSON.stringify({ checkpointReviewId: 'ckr_b' }), label: '' });
  usage.push({ sessionId: 'sessB3-w', model: 'm-w', costMicros: 200000 });
  usage.push({ sessionId: 'sessB1-r', model: 'm-r', costMicros: 400000 });
  // Receipt violations: jb1 has one non-merge commit with no approve review + one merge + one replay;
  // jb2 has one non-merge commit with no approve review. The one approve review is on tree 'tz'.
  jobCommits.jb1 = [
    { oid: 'o1', tree: 'tb1', isMerge: false, cleanMergeReplay: false },
    { oid: 'o2', tree: 'tbM', isMerge: true, cleanMergeReplay: false },
    { oid: 'o3', tree: 'tbR', isMerge: false, cleanMergeReplay: true },
  ];
  jobCommits.jb2 = [{ oid: 'o4', tree: 'tb2', isMerge: false, cleanMergeReplay: false }];
  reviews.push({ ticketId: 'TB3', kind: 'plan', tree: null, state: 'done', verdict: 'approve', confidence: 70, requestedAt: '2026-11-20T00:00:00Z' });
  reviews.push({ ticketId: 'TB3', kind: 'diff', tree: 'tz', state: 'done', verdict: 'approve', confidence: 85, requestedAt: '2026-11-20T01:00:00Z' });
  laneDiff.TB3 = { areas: ['a', 'b', 'c'], changedLines: 50 }; // big by areas
  laneDiff.TB4 = { areas: ['x'], changedLines: 500 }; // big by lines

  return { trial, enrollments, lanes, jobs, reviews, usage, workers, questions, gitFacts: { revertedJobIds, jobCommits, laneDiff } };
}

/** One temp data dir with its own core.db / usage.db — cleaned up by `t`. */
function makeDataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lane-trial-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runReportCli(argv) {
  const chunks = [];
  const out = { write: (text) => { chunks.push(String(text)); } };
  return S.laneTrialReport.main(argv, { out, err: out }).then((code) => ({ code, output: chunks.join('') }));
}
exports.memoryDb = memoryDb;
exports.injectedGit = injectedGit;
exports.mkRepo = mkRepo;
exports.stageFile = stageFile;
exports.ownerStore = ownerStore;
exports.laneTrialMutateFor = laneTrialMutateFor;
exports.world = world;
exports.doorDeps = doorDeps;
exports.refusalCode = refusalCode;
exports.verdictBlock = verdictBlock;
exports.insertRequested = insertRequested;
exports.writeMarker = writeMarker;
exports.runCheck = runCheck;
exports.responseRecorder = responseRecorder;
exports.jsonReq = jsonReq;
exports.withRuntimeToken = withRuntimeToken;
exports.job = job;
exports.guardrailDepsFor = guardrailDepsFor;
exports.landJob = landJob;
exports.failJob = failJob;
exports.endedLane = endedLane;
exports.trialFixture = trialFixture;
exports.makeDataDir = makeDataDir;
exports.runReportCli = runReportCli;
